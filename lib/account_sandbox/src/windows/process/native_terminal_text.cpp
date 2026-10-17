#include "native_terminal_text.h"
#include "error/error.shared_leaf.h"
#include <Windows.h>
#include <climits>

namespace account_sandbox::detail
{
        std::string utf8(std::wstring_view value)
        {
            if (value.empty()) return {};
            if (value.size() > INT_MAX) invalid("Launcher Unicode field too long");
            const int length = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(),
                static_cast<int>(value.size()), nullptr, 0, nullptr, nullptr);
            if (!length) fail("WideCharToMultiByte(launcher)");
            std::string bytes(length, '\0');
            if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(),
                static_cast<int>(value.size()), bytes.data(), length, nullptr, nullptr) != length)
                fail("WideCharToMultiByte(launcher data)");
            return bytes;
        }

        std::wstring wide(std::string_view value)
        {
            if (value.empty()) return {};
            if (value.size() > INT_MAX) invalid("Launcher UTF-8 field too long");
            const int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(),
                static_cast<int>(value.size()), nullptr, 0);
            if (!length) fail("MultiByteToWideChar(launcher)");
            std::wstring chars(length, L'\0');
            if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(),
                static_cast<int>(value.size()), chars.data(), length) != length)
                fail("MultiByteToWideChar(launcher data)");
            return chars;
        }

}
