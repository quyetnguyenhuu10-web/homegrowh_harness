// Non-invasive regression for the Computer Use V2 scroll amount.
// This validates the emitted SendInput event data without generating wheel
// input into whichever user window is currently focused.
#include "../src/windows/scroll_wheel.h"

#include <cstdint>
#include <iostream>
#include <numeric>
#include <vector>

namespace
{
    bool verify(std::int32_t delta, std::size_t expected_count)
    {
        using computer_use_v2::detail::windows::wheel_pulses;
        const auto pulses = wheel_pulses(delta);
        if (pulses.size() != expected_count)
        {
            std::cerr << "delta " << delta << " generated " << pulses.size()
                << " wheel events; expected " << expected_count << '\n';
            return false;
        }
        if (expected_count == 0) return true; // rejected zero/oversized requests
        const auto total = std::accumulate(pulses.begin(), pulses.end(), std::int64_t{0});
        if (total != delta)
        {
            std::cerr << "delta " << delta << " was changed to " << total << '\n';
            return false;
        }
        for (const auto pulse : pulses)
        {
            if (!pulse || pulse > 120 || pulse < -120 ||
                (pulse > 0) != (delta > 0))
            {
                std::cerr << "delta " << delta << " emitted an invalid wheel step " << pulse << '\n';
                return false;
            }
        }
        return true;
    }
}

int main()
{
    if (!verify(120, 1) || !verify(-120, 1) ||
        !verify(1200, 10) || !verify(2400, 20) ||
        !verify(-2400, 20) || !verify(250, 3) ||
        !verify(-250, 3) || !verify(0, 0) ||
        !verify(12001, 0) || !verify(-12001, 0))
        return 1;
    std::cout << "SCROLL_WHEEL_PULSES_PASS: 1200 -> 10 events, 2400 -> 20 events\n";
    return 0;
}
