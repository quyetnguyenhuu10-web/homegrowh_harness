#include "session_timeout.h"
#include <chrono>
#include <limits>
namespace sessions_v2::detail
{
    SessionTimeout::SessionTimeout(std::uint32_t timeout_ms, std::stop_source& cancellation)
        : watchdog_([this, timeout_ms, &cancellation]
        {
            std::unique_lock lock(mutex_);
            if (timeout_ms == (std::numeric_limits<std::uint32_t>::max)())
            {
                wake_.wait(lock, [this] { return cancelled_; });
                return;
            }
            if (wake_.wait_for(lock, std::chrono::milliseconds(timeout_ms), [this] { return cancelled_; })) return;
            expired_ = true;
            lock.unlock(); // The cancellation callback may call cancel().
            cancellation.request_stop();
        }) {}
    SessionTimeout::~SessionTimeout()
    {
        cancel();
        if (watchdog_.joinable()) watchdog_.join();
    }
    void SessionTimeout::cancel() noexcept
    {
        { std::lock_guard lock(mutex_); cancelled_ = true; }
        wake_.notify_all();
    }
}
