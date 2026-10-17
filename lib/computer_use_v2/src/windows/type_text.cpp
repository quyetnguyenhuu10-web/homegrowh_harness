#include "type_text.h"
#include <Windows.h>
#include <string>
#include <vector>
namespace computer_use_v2::detail::windows
{
    NativeOperationResult type_text_input(std::string_view text)
    {
        if (text.empty()) return NativeOperationResult::success(std::monostate{});
        const int wide_size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
            text.data(), static_cast<int>(text.size()), nullptr, 0);
        if (wide_size <= 0)
            return NativeOperationResult::failure({"type_text_input", "validation_error",
                "Text is not valid UTF-8", "MultiByteToWideChar", "win32", GetLastError()});
        std::wstring wide(static_cast<std::size_t>(wide_size), L'\0');
        if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()),
                wide.data(), wide_size) != wide_size)
            return NativeOperationResult::failure({"type_text_input", "system_error",
                "Converting UTF-8 text failed", "MultiByteToWideChar", "win32", GetLastError()});

        std::vector<INPUT> input;
        input.reserve(wide.size() * 2);
        for (const wchar_t character : wide)
        {
            INPUT down{};
            down.type = INPUT_KEYBOARD;
            down.ki.wScan = character;
            down.ki.dwFlags = KEYEVENTF_UNICODE;
            input.push_back(down);
            INPUT up = down;
            up.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
            input.push_back(up);
        }
        SetLastError(ERROR_SUCCESS);
        const UINT sent = SendInput(static_cast<UINT>(input.size()), input.data(), sizeof(INPUT));
        if (sent != input.size())
            return NativeOperationResult::failure({"type_text_input", "system_error",
                "Generating keyboard text input failed", "SendInput", "win32", GetLastError()});
        return NativeOperationResult::success(std::monostate{});
    }
}
