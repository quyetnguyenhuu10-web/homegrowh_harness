#include "move_cursor.h"

#include <Windows.h>

#include <algorithm>
#include <cmath>
#include <cstdint>

namespace computer_use_v2::detail::windows
{
    NativeOperationResult move_cursor_smooth(std::int32_t target_x, std::int32_t target_y)
    {
        // read_window_info returns physical window bounds under PMv2 DPI
        // awareness. If this function inherits a DPI-unaware Tool Runtime
        // thread, SetPhysicalCursorPos can interpret those physical numbers
        // in the *virtualized* 96-DPI desktop, multiplying the actual cursor
        // position by the monitor scale (125% -> taskbar at bottom-right).
        // Keep the entire animation and its verification in physical pixels.
        SetLastError(ERROR_SUCCESS);
        const auto previous_dpi = SetThreadDpiAwarenessContext(
            DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        if (!previous_dpi)
            return NativeOperationResult::failure({"move_cursor_smooth", "system_error",
                "Enabling physical cursor DPI awareness failed",
                "SetThreadDpiAwarenessContext", "win32", GetLastError()});
        struct RestoreDpi final
        {
            DPI_AWARENESS_CONTEXT previous;
            ~RestoreDpi() { (void)SetThreadDpiAwarenessContext(previous); }
        } restore{previous_dpi};

        POINT start{};
        SetLastError(ERROR_SUCCESS);
        if (!GetPhysicalCursorPos(&start))
            return NativeOperationResult::failure({"move_cursor_smooth", "system_error",
                "Reading the physical cursor position failed", "GetPhysicalCursorPos", "win32", GetLastError()});

        const double dx = static_cast<double>(target_x - start.x);
        const double dy = static_cast<double>(target_y - start.y);
        const double distance = std::sqrt(dx * dx + dy * dy);
        const int frames = static_cast<int>(std::clamp(distance / 24.0, 12.0, 36.0));
        for (int frame = 1; frame <= frames; ++frame)
        {
            const double t = static_cast<double>(frame) / static_cast<double>(frames);
            const double eased = t * t * (3.0 - 2.0 * t);
            const int x = start.x + static_cast<int>(std::lround(dx * eased));
            const int y = start.y + static_cast<int>(std::lround(dy * eased));
            SetLastError(ERROR_SUCCESS);
            if (!SetPhysicalCursorPos(x, y))
                return NativeOperationResult::failure({"move_cursor_smooth", "system_error",
                    "Moving the physical cursor failed", "SetPhysicalCursorPos", "win32", GetLastError()});
            Sleep(7);
        }
        POINT actual{};
        SetLastError(ERROR_SUCCESS);
        if (!GetPhysicalCursorPos(&actual))
            return NativeOperationResult::failure({"move_cursor_smooth", "system_error",
                "Verifying the physical cursor position failed", "GetPhysicalCursorPos",
                "win32", GetLastError()});
        // Never signal a successful move (and therefore allow the subsequent
        // click) if Windows clipped or redirected the cursor elsewhere.
        if (std::abs(static_cast<std::int64_t>(actual.x) - target_x) > 2 ||
            std::abs(static_cast<std::int64_t>(actual.y) - target_y) > 2)
            return NativeOperationResult::failure({"move_cursor_smooth", "position_mismatch",
                "Physical cursor is not at the requested target; refusing the action",
                "GetPhysicalCursorPos", "win32", 0});
        return NativeOperationResult::success(std::monostate{});
    }
}
