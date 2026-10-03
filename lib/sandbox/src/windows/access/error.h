#pragma once

#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <Windows.h>

#include "../../error/error_schema.h"

#include <filesystem>
#include <string>
#include <string_view>

namespace sandbox::detail::filesystem::windows
{
    [[nodiscard]] inline Error win32_error(
        std::string_view action,
        DWORD error,
        const std::optional<std::filesystem::path>& path = std::nullopt)
    {
        return sandbox::detail::make_native_error(
            std::string(action),
            error,
            path);
    }
}
