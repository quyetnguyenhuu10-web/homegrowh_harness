#include "session_timeout.h"

#include <chrono>
#include <cstdlib>
#include <iostream>
#include <limits>

#include <nlohmann/json.hpp>
#include <secrets>

namespace sessions::detail
{
    namespace
    {
        [[noreturn]] void exit_with_timeout_error(std::uint32_t timeout_ms) noexcept
        {
            try
            {
                const secrets::Error error{
                    "sessions",
                    "session_timeout",
                    "timeout",
                    "Session exceeded its timeout",
                    {{{"timeout_ms", timeout_ms}}},
                    {}};

                // session-api preserves a valid HHError written to stderr as the
                // lower-level cause when the runtime process exits non-zero.
                std::cerr << nlohmann::json(error).dump() << '\n';
                std::cerr.flush();
            }
            catch (...)
            {
                // The watchdog must still terminate a wedged runtime even if
                // diagnostics themselves cannot be serialized.
            }

            std::_Exit(EXIT_FAILURE);
        }
    }

    SessionTimeout::SessionTimeout(std::uint32_t timeout_ms)
        : watchdog_(
            [this, timeout_ms]
            {
                std::unique_lock lock(mutex_);
                // normalize_timeout_ms maps -1 to UINT32_MAX. It means no
                // deadline, not a watchdog that exits after ~49 days.
                if (timeout_ms == (std::numeric_limits<std::uint32_t>::max)())
                {
                    wake_.wait(lock, [this] { return cancelled_; });
                    return;
                }
                const bool cancelled = wake_.wait_for(
                    lock,
                    std::chrono::milliseconds(timeout_ms),
                    [this]
                    {
                        return cancelled_;
                    });

                if (cancelled)
                    return;

                exit_with_timeout_error(timeout_ms);
            })
    {
    }

    SessionTimeout::~SessionTimeout()
    {
        cancel();
        if (watchdog_.joinable())
            watchdog_.join();
    }

    void SessionTimeout::cancel() noexcept
    {
        {
            std::lock_guard lock(mutex_);
            if (cancelled_)
                return;
            cancelled_ = true;
        }
        wake_.notify_all();
    }
}
