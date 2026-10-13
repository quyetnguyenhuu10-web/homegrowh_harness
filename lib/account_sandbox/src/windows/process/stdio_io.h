#pragma once
#include "windows/resource.h"
#include <stop_token>
#include <functional>

namespace account_sandbox::detail
{
    struct io_stop final
    {
        handle event;
        std::optional<std::stop_callback<std::function<void()>>> callback;
        explicit io_stop(std::stop_token);
    };
    DWORD pipe_transfer(HANDLE, void* data, DWORD length, bool write, HANDLE stop_event);
    bool connect_pipe(HANDLE, HANDLE process, DWORD process_id, DWORD timeout, HANDLE stop_event);
}
