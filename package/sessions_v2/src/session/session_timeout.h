#pragma once
#include <condition_variable>
#include <cstdint>
#include <mutex>
#include <thread>
#include <atomic>
#include <stop_token>
namespace sessions_v2::detail
{
    class SessionTimeout final
    {
    public:
        SessionTimeout(std::uint32_t timeout_ms, std::stop_source& cancellation);
        ~SessionTimeout();
        SessionTimeout(const SessionTimeout&) = delete;
        SessionTimeout& operator=(const SessionTimeout&) = delete;
        void cancel() noexcept;
        bool expired() const noexcept { return expired_.load(); }
    private:
        std::mutex mutex_;
        std::condition_variable wake_;
        bool cancelled_ = false;
        std::atomic<bool> expired_{false};
        std::thread watchdog_;
    };
}
