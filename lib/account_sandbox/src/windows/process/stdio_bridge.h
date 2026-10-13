#pragma once
#include <account_sandbox>
#include "windows/resource.h"
#include <array>
#include <atomic>
#include <mutex>
#include <thread>

namespace account_sandbox::detail
{
    class stdio_bridge final
    {
        const native_request& request_;
        std::array<handle, 4> pipes_;
        std::array<std::jthread, 4> pumps_;
        std::array<handle, 4> thread_handles_, ready_, done_;
        std::mutex mutex_;
        std::vector<Error> errors_;
        std::string stdout_, stderr_;
        std::atomic<bool> flushing_{false};
        void write_input(std::stop_token) noexcept;
        void read_output(unsigned, std::stop_token) noexcept;
        void add_error(const std::exception&) noexcept;
        void stop_input();
        void control_terminal(std::stop_token) noexcept;
    public:
        std::array<std::wstring, 4> names;
        handle failed;
        stdio_bridge(const native_request&, const std::wstring& host_sid, const std::wstring& account_sid);
        ~stdio_bridge();
        void start(HANDLE process, DWORD pid);
        void finish(result&, bool cancel);
    };
}
