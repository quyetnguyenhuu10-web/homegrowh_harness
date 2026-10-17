#include "read_cursor.h"

#include <Windows.h>

namespace computer_use_v2::detail::windows
{
    NativeResult<NativeCursor> read_cursor()
    {
        SetLastError(ERROR_SUCCESS);
        const auto previous = SetThreadDpiAwarenessContext(
            DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        if (!previous)
            return NativeResult<NativeCursor>::failure({
                "read_cursor", "system_error", "Enabling physical cursor DPI awareness failed",
                "SetThreadDpiAwarenessContext", "win32", GetLastError()});

        struct RestoreDpi final
        {
            DPI_AWARENESS_CONTEXT previous;
            ~RestoreDpi() { (void)SetThreadDpiAwarenessContext(previous); }
        } restore{previous};

        CURSORINFO state{};
        state.cbSize = sizeof(state);
        SetLastError(ERROR_SUCCESS);
        if (!GetCursorInfo(&state))
            return NativeResult<NativeCursor>::failure({
                "read_cursor", "system_error", "Reading cursor visibility failed",
                "GetCursorInfo", "win32", GetLastError()});

        // Match capture_window_pixels and move_cursor_smooth: physical pixels.
        POINT position{};
        SetLastError(ERROR_SUCCESS);
        if (!GetPhysicalCursorPos(&position))
            return NativeResult<NativeCursor>::failure({
                "read_cursor", "system_error", "Reading physical cursor hotspot failed",
                "GetPhysicalCursorPos", "win32", GetLastError()});

        return NativeResult<NativeCursor>::success({
            position.x, position.y, (state.flags & CURSOR_SHOWING) != 0});
    }
}
