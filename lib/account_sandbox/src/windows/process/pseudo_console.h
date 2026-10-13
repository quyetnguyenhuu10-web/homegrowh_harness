#pragma once
#include "child_stdio.h"
#include "console_streams.h"
#include <account_sandbox>
#include <mutex>
#include <condition_variable>
#include <thread>
namespace account_sandbox::detail
{
    class pseudo_console final
    {
        HPCON console_ = nullptr;
        console_streams streams_;
        HANDLE control_;
        HANDLE job_ = nullptr; // Owned duplicate; never a model-selected PID.
        std::jthread controller_;
        std::mutex mutex_;
        std::condition_variable control_wake_;
        bool kill_pending_ = false, kill_ack_sent_ = false;
        std::vector<Error> errors_;
        void control(std::stop_token) noexcept;
    public:
        pseudo_console(const child_stdio&, std::uint16_t columns, std::uint16_t rows);
        ~pseudo_console();
        HPCON get() const noexcept { return console_; }
        void bind_job(HANDLE job);
        void announce(DWORD process_id) noexcept;
        void attached() { streams_.attached(); }
        void finish(result&);
    };
}
