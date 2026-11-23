#pragma once

#include <account_sandbox>
#include <nlohmann/json.hpp>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <exception>
#include <functional>
#include <mutex>
#include <optional>
#include <stop_token>
#include <string>
#include <thread>
#include <string_view>

namespace tool_dispatcher::native
{
    class ToolWorker final
    {
    public:
        explicit ToolWorker(account_sandbox::native_request&& request, std::stop_token close_token = {},
            bool unrestricted = false);
        ~ToolWorker();
        ToolWorker(const ToolWorker&) = delete;
        ToolWorker& operator=(const ToolWorker&) = delete;
        nlohmann::json execute(const nlohmann::json& call, std::uint32_t timeout_ms);
        void finish();
        void cancel() noexcept;
    private:
        static account_sandbox::Result<std::optional<std::string>> input(void*, std::stop_token);
        static account_sandbox::Result<void> output(void*, std::string_view);
        void run(std::stop_token stop) noexcept;
        account_sandbox::native_request request_;
        bool unrestricted_ = false;
        std::mutex mutex_;
        std::condition_variable wake_;
        std::deque<std::string> input_;
        std::deque<nlohmann::json> output_;
        std::string partial_output_;
        std::exception_ptr error_;
        std::uint64_t command_id_ = 0;
        bool closing_ = false;
        bool done_ = false;
        std::jthread process_;
        std::optional<std::stop_callback<std::function<void()>>> close_callback_;
    };
}
