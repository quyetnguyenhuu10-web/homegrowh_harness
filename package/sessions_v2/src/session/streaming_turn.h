#pragma once

#include <session_v2>
#include <request/turn.h>
#include <tool/tool_call.h>
#include <condition_variable>
#include <functional>
#include <filesystem>
#include <map>
#include <mutex>
#include <optional>
#include <stop_token>
#include <thread>

namespace sessions_v2::detail
{
    struct TurnInput final
    {
        std::string credential_signature;
        std::string endpoint;
        std::string model_id;
        nlohmann::json request_options = nlohmann::json::object();
        nlohmann::json request_protocol = nlohmann::json::object();
        sessions_v2::TransportProvider selected_provider;
        std::string compaction_prompt;
        std::string context_prompt;
        nlohmann::json session_current;
        nlohmann::json tool_definitions;
        nlohmann::json history;
        bool compact;
        std::filesystem::path workspace_path;
        bool image_enabled = false;
    };

    class StreamingTurn final
    {
    public:
        StreamingTurn(TurnInput&& input, std::uint64_t id, std::uint64_t baseline,
            std::uint64_t limit, std::stop_token close_token = {});
        ~StreamingTurn();
        StreamingTurn(const StreamingTurn&) = delete;
        StreamingTurn& operator=(const StreamingTurn&) = delete;
        StreamingRequestStatus status();
        StreamingRequestStatus wait();
        nlohmann::json reserve(std::uint64_t id, std::uint64_t index);
        void accept(std::uint64_t index, HandledToolCall&& handled);
        void require_complete(std::uint64_t id);
        nlohmann::json request_messages();
        void rebase_usage_checkpoint(std::uint64_t checkpoint);
        TurnResult take_result();
        nlohmann::json results();
        nlohmann::json canonical_calls();
        // Snapshot provider-confirmed IDs that have no accepted tool result.
        // Safe after stopping the model thread; excludes synthetic snapshot IDs.
        nlohmann::json unresolved_calls();
        void cancel() noexcept;
    private:
        struct Entry final
        {
            nlohmann::json call;
            nlohmann::json snapshot_call;
            nlohmann::json canonical;
            nlohmann::json result;
            bool snapshot_ready = false;
            bool ready = false;
            bool running = false;
            bool completed = false;
        };
        using Queue = std::map<std::uint64_t, Entry>;
        Queue::iterator next();
        StreamingRequestStatus locked_status();
        void observe(const nlohmann::json& snapshot, const nlohmann::json& tool_definitions);
        void run(TurnInput&& input, std::stop_token stop) noexcept;
        void check_error();
        void require_id(std::uint64_t id);
        std::uint64_t usage();
        void emit_usage();

        std::mutex mutex_;
        std::condition_variable changed_;
        Queue queue_;
        const std::uint64_t id_;
        std::uint64_t baseline_;
        const std::uint64_t limit_;
        std::uint64_t completed_ = 0;
        bool done_ = false;
        bool exact_ = false;
        nlohmann::json request_messages_ = nlohmann::json::array();
        nlohmann::json results_ = nlohmann::json::array();
        std::optional<TurnResult> result_;
        std::exception_ptr error_;
        std::jthread model_;
        std::optional<std::stop_callback<std::function<void()>>> close_callback_;
    };
}
