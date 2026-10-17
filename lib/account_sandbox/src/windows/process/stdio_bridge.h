#pragma once
#include "error/error.shared_leaf.h"
#include <array>
#include <atomic>
#include <memory>
#include <mutex>
#include <thread>

namespace account_sandbox::detail
{
    struct close_bridge_handle final
    {
        void operator()(void* value) const noexcept
        {
            if (value && value != INVALID_HANDLE_VALUE && !CloseHandle(value))
                record_cleanup("CloseHandle", GetLastError());
        }
    };
    using bridge_handle = std::unique_ptr<void, close_bridge_handle>;

    class stdio_bridge final
    {
        const native_request& request_;
        std::array<bridge_handle, 4> pipes_;
        std::array<std::jthread, 4> pumps_;
        std::array<bridge_handle, 4> thread_handles_, ready_, done_;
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
        bridge_handle failed;
        stdio_bridge(const native_request&, const std::wstring& host_sid,
            const std::wstring& account_sid, const std::wstring& pipe_id);
        ~stdio_bridge();
        void start(HANDLE process, DWORD pid);
        void finish(result&, bool cancel);
    };
}
