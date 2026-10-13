#pragma once

#include "../error.h"

#include <Windows.h>
#include <string>
#include <string_view>

namespace computer_use::detail::windows
{
    inline std::string utf8(std::wstring_view text, std::string_view operation)
    {
        if (text.empty()) return {};
        if (text.size() > static_cast<std::size_t>(INT_MAX))
            throw ErrorException(error(operation, "validation_error", "Text exceeds Win32 conversion limit"));
        const int length = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS,
            text.data(), static_cast<int>(text.size()), nullptr, 0, nullptr, nullptr);
        if (length == 0)
            throw ErrorException(os_error(operation, "WideCharToMultiByte", GetLastError(), "win32"));
        std::string output(static_cast<std::size_t>(length), '\0');
        if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text.data(),
            static_cast<int>(text.size()), output.data(), length, nullptr, nullptr) != length)
            throw ErrorException(os_error(operation, "WideCharToMultiByte", GetLastError(), "win32"));
        return output;
    }

    inline std::wstring wide(std::string_view text, std::string_view operation)
    {
        if (text.empty()) return {};
        if (text.size() > static_cast<std::size_t>(INT_MAX))
            throw ErrorException(error(operation, "validation_error", "Text exceeds Win32 conversion limit"));
        const int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
            text.data(), static_cast<int>(text.size()), nullptr, 0);
        if (length == 0)
            throw ErrorException(os_error(operation, "MultiByteToWideChar", GetLastError(), "win32"));
        std::wstring output(static_cast<std::size_t>(length), L'\0');
        if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(),
            static_cast<int>(text.size()), output.data(), length) != length)
            throw ErrorException(os_error(operation, "MultiByteToWideChar", GetLastError(), "win32"));
        return output;
    }
}
