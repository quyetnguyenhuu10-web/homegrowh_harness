#include "enumerate_windows.h"

#include <Windows.h>

#include <cstdint>
#include <string>
#include <vector>

namespace computer_use_v2::detail::windows
{
    namespace
    {
        std::string utf8(const std::wstring& value)
        {
            if (value.empty()) return {};
            const int count = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(),
                static_cast<int>(value.size()), nullptr, 0, nullptr, nullptr);
            if (count <= 0) return {};
            std::string output(static_cast<std::size_t>(count), '\0');
            if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(),
                    static_cast<int>(value.size()), output.data(), count, nullptr, nullptr) <= 0)
                return {};
            return output;
        }

        std::wstring window_text(HWND window)
        {
            const int length = GetWindowTextLengthW(window);
            if (length <= 0) return {};
            std::wstring value(static_cast<std::size_t>(length) + 1, L'\0');
            const int copied = GetWindowTextW(window, value.data(), static_cast<int>(value.size()));
            if (copied <= 0) return {};
            value.resize(static_cast<std::size_t>(copied));
            return value;
        }

        std::wstring class_name(HWND window)
        {
            std::wstring value(256, L'\0');
            const int copied = GetClassNameW(window, value.data(), static_cast<int>(value.size()));
            if (copied <= 0) return {};
            value.resize(static_cast<std::size_t>(copied));
            return value;
        }

        struct EnumerateContext
        {
            bool visible_only = true;
            HWND foreground = nullptr;
            std::vector<NativeWindow> windows;
        };

        BOOL CALLBACK enumerate_callback(HWND window, LPARAM parameter)
        {
            auto& context = *reinterpret_cast<EnumerateContext*>(parameter);
            const bool visible = IsWindowVisible(window) != FALSE;
            if (context.visible_only && !visible) return TRUE;

            const auto title = window_text(window);
            if (title.empty()) return TRUE;

            DWORD process_id = 0;
            GetWindowThreadProcessId(window, &process_id);
            context.windows.push_back(NativeWindow{
                static_cast<std::uint64_t>(reinterpret_cast<std::uintptr_t>(window)),
                process_id,
                utf8(title),
                utf8(class_name(window)),
                visible,
                window == context.foreground,
            });
            return TRUE;
        }
    }

    NativeResult<std::vector<NativeWindow>> enumerate_windows(bool visible_only)
    {
        EnumerateContext context;
        context.visible_only = visible_only;
        context.foreground = GetForegroundWindow();
        SetLastError(ERROR_SUCCESS);
        if (!EnumWindows(enumerate_callback, reinterpret_cast<LPARAM>(&context)))
        {
            const DWORD code = GetLastError();
            return NativeResult<std::vector<NativeWindow>>::failure({
                "enumerate_windows", "system_error", "EnumWindows failed", "EnumWindows", "win32", code});
        }
        return NativeResult<std::vector<NativeWindow>>::success(std::move(context.windows));
    }
}
