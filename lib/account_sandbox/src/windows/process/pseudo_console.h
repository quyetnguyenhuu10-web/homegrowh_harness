#pragma once
#include "error/error.shared_leaf.h"
#include <array>
#include <condition_variable>
#include <memory>
#include <mutex>
#include <thread>

namespace account_sandbox::detail
{
    // This private implementation lives in pseudo_console.cpp; it is part
    // of the same ConPTY leaf and is never included or called by another leaf.
    class console_streams;

    class pseudo_console final
    {
        HPCON console_ = nullptr;
        std::unique_ptr<console_streams> streams_;
        HANDLE control_;
        HANDLE job_ = nullptr; // Owned duplicate; never a model-selected PID.
        std::jthread controller_;
        std::mutex mutex_;
        std::condition_variable control_wake_;
        bool kill_pending_ = false, kill_ack_sent_ = false, kill_completed_ = false;
        std::vector<Error> errors_;
        void control(std::stop_token) noexcept;
    public:
        pseudo_console(HANDLE named_input, HANDLE named_output, HANDLE control,
            std::uint16_t columns, std::uint16_t rows);
        ~pseudo_console();
        HPCON get() const noexcept { return console_; }
        void bind_job(HANDLE job);
        void announce(DWORD process_id) noexcept;
        void attached();
        void finish(result&);
        // True only when TerminateJobObject succeeded AND its acknowledgement
        // was delivered over the PTY control pipe.
        bool kill_acknowledged();
    };
}
