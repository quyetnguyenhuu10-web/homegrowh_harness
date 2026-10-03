#pragma once

#include <sandbox>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <exception>
#include <functional>
#include <mutex>
#include <optional>
#include <stop_token>
#include <thread>

namespace sessions::detail
{
    class ToolWorker final
    {
    public:
        explicit ToolWorker(sandbox::process_request&& request, std::stop_token close_token = {});
        ~ToolWorker();
        ToolWorker(const ToolWorker&) = delete;
        ToolWorker& operator=(const ToolWorker&) = delete;
        nlohmann::json execute(const nlohmann::json& call, std::uint32_t timeout_ms);
        void finish(std::uint32_t timeout_ms);
        void cancel() noexcept;
    private:
        static sandbox::Result<std::optional<std::string>> input(void*, std::stop_token);
        static sandbox::Result<void> output(void*, std::string_view);
        void run(std::stop_token stop) noexcept;
        sandbox::process_request request_;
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
