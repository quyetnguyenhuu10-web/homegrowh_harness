#include <session_v2>
#include "session_internal.h"

#include <error/error.shared_leaf.h>
#include <mutex>
#include <string>

namespace sessions_v2
{
    nlohmann::json enqueue_user_message(Session& session,
        const std::string& input_id, const std::string& content)
    {
        if (!session.data_)
            throw ErrorException(Error{"sessions_v2", "enqueue_user_message", "state_error",
                "Session is closed", {}, {}});
        if (input_id.empty() || input_id.size() > 256 || input_id.find('\0') != std::string::npos
            || content.empty() || content.size() > 65536 || content.find('\0') != std::string::npos)
            throw ErrorException(Error{"sessions_v2", "enqueue_user_message", "validation_error",
                "input_id and content must be nonempty bounded strings without NUL",
                {{{"input_id_length", input_id.size()}, {"content_length", content.size()}}}, {}});
        auto& data = *session.data_;
        std::lock_guard lock(data.intervention_mutex);
        if (!data.intervention_accepting || data.close_token.stop_requested())
            throw ErrorException(Error{"sessions_v2", "enqueue_user_message", "state_error",
                "Active Session no longer accepts user messages", {{{"input_id", input_id}}}, {}});
        const auto existing = data.accepted_user_messages.find(input_id);
        if (existing != data.accepted_user_messages.end())
        {
            if (existing->second != content)
                throw ErrorException(Error{"sessions_v2", "enqueue_user_message", "validation_error",
                    "input_id was reused with different content", {{{"input_id", input_id}}}, {}});
            return {{"input_id", input_id}, {"status", "duplicate"},
                {"queue_depth", data.pending_user_messages.size()}};
        }
        if (data.pending_user_messages.size() >= 128)
            throw ErrorException(Error{"sessions_v2", "enqueue_user_message", "capacity_error",
                "Active Session message queue is full", {{{"capacity", 128}}}, {}});
        data.accepted_user_messages.emplace(input_id, content);
        data.pending_user_messages.emplace_back(input_id, content);
        return {{"input_id", input_id}, {"status", "queued"},
            {"queue_depth", data.pending_user_messages.size()}};
    }
}
