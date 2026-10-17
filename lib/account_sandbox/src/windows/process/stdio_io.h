#pragma once
#include "error/error.shared_leaf.h"
#include <stop_token>
#include <functional>
#include <memory>

namespace account_sandbox::detail
{
    struct close_stdio_event final
    {
        void operator()(void* event) const noexcept
        {
            if (event && event != INVALID_HANDLE_VALUE && !CloseHandle(event))
                record_cleanup("CloseHandle", GetLastError());
        }
    };
    using stdio_event = std::unique_ptr<void, close_stdio_event>;

    struct io_stop final
    {
        stdio_event event;
        std::optional<std::stop_callback<std::function<void()>>> callback;
        explicit io_stop(std::stop_token);
    };
    DWORD pipe_transfer(HANDLE, void* data, DWORD length, bool write, HANDLE stop_event);
    bool connect_pipe(HANDLE, HANDLE process, DWORD process_id, DWORD timeout, HANDLE stop_event);
}
