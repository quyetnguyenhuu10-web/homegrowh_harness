#pragma once
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <Windows.h>
#include "../../error/error.h"
#include <memory>
namespace tool_runtime::detail::process
{
    inline Error win32_error(std::string_view operation, std::string_view api, DWORD code,
        nlohmann::json&& details = nlohmann::json::object())
    {
        Error error = make_system_error(operation, api, {static_cast<int>(code), std::system_category()}, std::move(details));
        error.data.front()["code"] = code;
        return error;
    }
    struct handle_closer
    {
        DWORD* error_code = nullptr;
        void operator()(void* value) const noexcept
        {
            if (value && value != INVALID_HANDLE_VALUE && !CloseHandle(static_cast<HANDLE>(value)))
                if (error_code) *error_code = GetLastError();
        }
    };
    using unique_handle = std::unique_ptr<void, handle_closer>;
    struct pipe_pair
    {
        unique_handle read{nullptr, handle_closer{}}, write{nullptr, handle_closer{}};
    };
}
