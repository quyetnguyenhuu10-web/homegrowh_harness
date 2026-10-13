#include "backend.h"
#include "utf.h"
#include "dpi.h"

#include <Windows.h>
#include <algorithm>
#include <cstdint>
#include <limits>
#include <vector>

namespace computer_use::detail::windows
{
    namespace
    {
        struct Enumeration
        {
            bool visible_only;
            std::vector<Window> windows;
            std::optional<Error> error;
        };

        BOOL CALLBACK enumerate(HWND hwnd, LPARAM lparam)
        {
            auto& state = *reinterpret_cast<Enumeration*>(lparam);
            try
            {
                const bool visible = IsWindowVisible(hwnd) != FALSE;
                if (state.visible_only && !visible) return TRUE;

                // GetWindowTextW retrieves another process's caption without
                // synchronously messaging that process's custom controls.
                SetLastError(ERROR_SUCCESS);
                const int length = GetWindowTextLengthW(hwnd);
                if (length == 0 && GetLastError() != ERROR_SUCCESS)
                    throw ErrorException(os_error("list_windows", "GetWindowTextLengthW", GetLastError(), "win32"));
                std::wstring title(static_cast<std::size_t>(length) + 1, L'\0');
                SetLastError(ERROR_SUCCESS);
                const int copied = GetWindowTextW(hwnd, title.data(), static_cast<int>(title.size()));
                if (copied == 0 && length != 0 && GetLastError() != ERROR_SUCCESS)
                    throw ErrorException(os_error("list_windows", "GetWindowTextW", GetLastError(), "win32"));
                title.resize(static_cast<std::size_t>(copied));

                std::vector<wchar_t> class_buffer(512);
                SetLastError(ERROR_SUCCESS);
                const int class_length = GetClassNameW(hwnd, class_buffer.data(), static_cast<int>(class_buffer.size()));
                if (class_length == 0)
                    throw ErrorException(os_error("list_windows", "GetClassNameW", GetLastError(), "win32"));
                DWORD pid = 0;
                if (!GetWindowThreadProcessId(hwnd, &pid))
                    throw ErrorException(os_error("list_windows", "GetWindowThreadProcessId", GetLastError(), "win32"));
                state.windows.push_back({static_cast<WindowHandle>(reinterpret_cast<std::uintptr_t>(hwnd)),
                    pid, utf8(title, "list_windows"),
                    utf8({class_buffer.data(), static_cast<std::size_t>(class_length)}, "list_windows"), visible});
                return TRUE;
            }
            catch (...)
            {
                state.error = exception_error("list_windows");
                return FALSE;
            }
        }
    }

    Result<std::vector<Window>> list_windows(bool visible_only)
    {
        Enumeration state{visible_only, {}, std::nullopt};
        SetLastError(ERROR_SUCCESS);
        const BOOL success = EnumWindows(enumerate, reinterpret_cast<LPARAM>(&state));
        if (state.error) return Result<std::vector<Window>>::failure(std::move(*state.error));
        if (!success)
            return Result<std::vector<Window>>::failure(os_error("list_windows", "EnumWindows", GetLastError(), "win32"));
        return Result<std::vector<Window>>::success(std::move(state.windows));
    }

    OperationResult click_at(Point point)
    {
        PhysicalDpi awareness("click_at");
        // Explicit coordinate operation only; never an internal fallback.
        const int origin_x = GetSystemMetrics(SM_XVIRTUALSCREEN);
        const int origin_y = GetSystemMetrics(SM_YVIRTUALSCREEN);
        const int width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        const int height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        if (width <= 1 || height <= 1)
            return OperationResult::failure(error("click_at", "system_error", "Invalid virtual desktop dimensions",
                {{"api", "GetSystemMetrics"}, {"width", width}, {"height", height}}));

        const std::int64_t dx = static_cast<std::int64_t>(point.x) - origin_x;
        const std::int64_t dy = static_cast<std::int64_t>(point.y) - origin_y;
        if (dx < 0 || dy < 0 || dx >= width || dy >= height)
            return OperationResult::failure(error("click_at", "validation_error", "Point is outside the virtual desktop",
                {{"x", point.x}, {"y", point.y}}));

        const LONG absolute_x = static_cast<LONG>((dx * 65535 + (width - 1) / 2) / (width - 1));
        const LONG absolute_y = static_cast<LONG>((dy * 65535 + (height - 1) / 2) / (height - 1));
        INPUT inputs[3]{};
        for (auto& input : inputs) input.type = INPUT_MOUSE;
        inputs[0].mi.dx = absolute_x;
        inputs[0].mi.dy = absolute_y;
        inputs[0].mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
        inputs[1].mi.dwFlags = MOUSEEVENTF_LEFTDOWN;
        inputs[2].mi.dwFlags = MOUSEEVENTF_LEFTUP;
        SetLastError(ERROR_SUCCESS);
        const UINT injected = SendInput(3, inputs, sizeof(INPUT));
        if (injected != 3)
            return OperationResult::failure(error("click_at", "system_error", "SendInput injected fewer events than requested",
                {{"api", "SendInput"}, {"code", GetLastError()}, {"category", "win32"},
                    {"injected", injected}, {"requested", 3}, {"x", point.x}, {"y", point.y}}));
        return OperationResult::success(std::monostate{});
    }
}
