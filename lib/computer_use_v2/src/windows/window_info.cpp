#include "window_info.h"

#include <Windows.h>

#include <cstdint>
#include <string>

namespace computer_use_v2::detail::windows
{
    namespace
    {
        class DpiContext final
        {
        public:
            DpiContext() noexcept
            {
                SetLastError(ERROR_SUCCESS);
                previous_ = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
                error_ = previous_ ? ERROR_SUCCESS : GetLastError();
            }

            ~DpiContext() noexcept
            {
                if (previous_) (void)SetThreadDpiAwarenessContext(previous_);
            }

            [[nodiscard]] bool active() const noexcept { return previous_ != nullptr; }
            [[nodiscard]] DWORD error() const noexcept { return error_; }

        private:
            DPI_AWARENESS_CONTEXT previous_ = nullptr;
            DWORD error_ = ERROR_SUCCESS;
        };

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
    }

    NativeResult<NativeWindowInfo> read_window_info(std::uint64_t handle)
    {
        DpiContext dpi;
        if (!dpi.active())
            return NativeResult<NativeWindowInfo>::failure({"read_window_info", "system_error",
                "Enabling physical-pixel DPI awareness failed", "SetThreadDpiAwarenessContext", "win32",
                dpi.error()});

        const HWND window = reinterpret_cast<HWND>(static_cast<std::uintptr_t>(handle));
        if (!window || !IsWindow(window))
            return NativeResult<NativeWindowInfo>::failure({
                "read_window_info", "not_found", "Window handle is not valid", "IsWindow", "win32", 0});

        DWORD process_id = 0;
        SetLastError(ERROR_SUCCESS);
        if (GetWindowThreadProcessId(window, &process_id) == 0 || process_id == 0)
            return NativeResult<NativeWindowInfo>::failure({"read_window_info", "system_error",
                "Reading target window process id failed", "GetWindowThreadProcessId", "win32", GetLastError()});

        RECT bounds{};
        SetLastError(ERROR_SUCCESS);
        if (!GetWindowRect(window, &bounds))
            return NativeResult<NativeWindowInfo>::failure({"read_window_info", "system_error",
                "Reading target window bounds failed", "GetWindowRect", "win32", GetLastError()});

        const HWND foreground = GetForegroundWindow();
        NativeWindowInfo output;
        output.handle = handle;
        output.process_id = process_id;
        output.title = utf8(window_text(window));
        output.class_name = utf8(class_name(window));
        output.visible = IsWindowVisible(window) != FALSE;
        output.foreground = foreground && GetAncestor(foreground, GA_ROOT) == window;
        output.x = bounds.left;
        output.y = bounds.top;
        output.width = bounds.right - bounds.left;
        output.height = bounds.bottom - bounds.top;
        output.minimized = IsIconic(window) != FALSE;
        output.maximized = IsZoomed(window) != FALSE;
        return NativeResult<NativeWindowInfo>::success(std::move(output));
    }
}
