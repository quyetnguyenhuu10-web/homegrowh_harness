// Regression: Computer Use receives physical pixels from read_window_info.
// At 125% desktop DPI the old move_cursor_smooth executed in a DPI-unaware
// thread and sent those physical coordinates as virtualized logical pixels,
// landing on the taskbar instead of the requested window point.
//
// This test does NOT click or press keys. It restores the original cursor
// position even when the assertion fails.
#include "../src/windows/move_cursor.h"

#include <Windows.h>

#include <cmath>
#include <cstdint>
#include <iostream>

namespace
{
    struct PhysicalCursorRestore
    {
        POINT original{};
        explicit PhysicalCursorRestore(const POINT& point) : original(point) {}
        ~PhysicalCursorRestore()
        {
            const auto previous = SetThreadDpiAwarenessContext(
                DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            (void)SetPhysicalCursorPos(original.x, original.y);
            if (previous) (void)SetThreadDpiAwarenessContext(previous);
        }
    };
}

int main()
{
    const auto previous = SetThreadDpiAwarenessContext(
        DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    if (!previous) return 2;

    POINT original{};
    if (!GetPhysicalCursorPos(&original))
    {
        (void)SetThreadDpiAwarenessContext(previous);
        return 3;
    }
    PhysicalCursorRestore restore(original);
    const int width = GetSystemMetrics(SM_CXSCREEN);
    const int height = GetSystemMetrics(SM_CYSCREEN);
    const int target_x = width * 13 / 20;   // 65% across primary display
    const int target_y = height * 11 / 20;  // 55% down, safely above taskbar
    if (width <= 0 || height <= 0)
    {
        (void)SetThreadDpiAwarenessContext(previous);
        return 4;
    }

    // Force the same inherited DPI-unaware thread context as Tool Runtime.
    const auto physical = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_UNAWARE);
    if (!physical)
    {
        (void)SetThreadDpiAwarenessContext(previous);
        return 5;
    }
    const auto moved = computer_use_v2::detail::windows::move_cursor_smooth(target_x, target_y);
    (void)SetThreadDpiAwarenessContext(physical);

    POINT actual{};
    const bool got_actual = GetPhysicalCursorPos(&actual) != FALSE;
    (void)SetThreadDpiAwarenessContext(previous);
    if (!moved || !got_actual)
    {
        std::cerr << "Physical cursor move failed";
        if (!moved) std::cerr << ": " << moved.error->message;
        std::cerr << '\n';
        return 6;
    }
    if (std::abs(static_cast<std::int64_t>(actual.x) - target_x) > 2 ||
        std::abs(static_cast<std::int64_t>(actual.y) - target_y) > 2)
    {
        std::cerr << "Physical cursor DPI mismatch: expected (" << target_x << ','
                  << target_y << "), actual (" << actual.x << ',' << actual.y
                  << ")\n";
        return 7;
    }
    std::cout << "MOVE_CURSOR_DPI_PASS: (" << target_x << ',' << target_y
              << ") actual (" << actual.x << ',' << actual.y << ")\n";
    return 0;
}
