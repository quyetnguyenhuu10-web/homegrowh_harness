#include "session_internal.h"
#include "streaming_turn.h"
#include <context/context.h>
#include <context/tool_result_projection.h>
#include <util/history.h>
#include <error/error.shared_leaf.h>
#include <error/event_port.h>
#include <event_port>
#include <tool/mcp_catalog.h>

namespace sessions_v2
{
    namespace
    {
        void fail(detail::SessionData& data)
        {
            detail::fail_session(data, std::current_exception());
            if (data.failure) detail::emit_session_failure(*data.failure);
        }
    }

    std::uint64_t start_request(Session& session, RequestStage&& stage)
    {
        if (!session.data_) throw std::logic_error("session is closed");
        auto& data = *session.data_;
        detail::require_stage(data, SessionState::request, stage.generation_, stage.token_);
        try
        {
            detail::require_not_cancelled(data, "start_request");
            const auto id = stage.token_;
            data.streaming_turn = std::make_unique<detail::StreamingTurn>(detail::TurnInput{
                data.credential_signature, data.endpoint, data.model_id,
                data.request_options, data.request_protocol, data.selected_provider,
                data.compaction_prompt, data.runtime_context.empty() ? data.context_prompt
                    : data.context_prompt + "\n\n" + data.runtime_context, data.session_current, data.tool_definitions, data.history, stage.compact_,
                data.workspace_path, data.image_enabled, detail::mcp_event_origins(data.mcp_tools),
                data.applied_user_messages},
                id, stage.context_usage_, data.context_limit, data.close_token);
            data.applied_user_messages.clear();
            detail::reset_current_messages(data.session_current);
            data.tool_context_started = false;
            detail::commit_stage(data, SessionState::streaming);
            return id;
        }
        catch (...) { fail(data); throw; }
    }
}
