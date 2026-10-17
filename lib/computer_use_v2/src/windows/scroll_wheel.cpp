#include "scroll_wheel.h"

#include <Windows.h>

#include <cstdint>

namespace computer_use_v2::detail::windows
{
    namespace
    {
        constexpr std::int32_t max_pulses_per_call = 100;
        constexpr std::int32_t max_delta = WHEEL_DELTA * max_pulses_per_call;
        constexpr DWORD interval_ms = 10;
    }

    std::vector<std::int32_t> wheel_pulses(std::int32_t delta)
    {
        const auto signed_delta = static_cast<std::int64_t>(delta);
        const auto magnitude = signed_delta < 0 ? -signed_delta : signed_delta;
        if (!magnitude || magnitude > max_delta) return {};
        const auto direction = signed_delta < 0 ? -1 : 1;
        std::vector<std::int32_t> pulses;
        pulses.reserve(static_cast<std::size_t>((magnitude + WHEEL_DELTA - 1) / WHEEL_DELTA));
        auto remaining = magnitude;
        while (remaining)
        {
            const auto step = remaining < WHEEL_DELTA ? remaining : WHEEL_DELTA;
            pulses.push_back(static_cast<std::int32_t>(direction * step));
            remaining -= step;
        }
        return pulses;
    }

    NativeOperationResult scroll_wheel(std::int32_t delta)
    {
        const auto pulses = wheel_pulses(delta);
        if (pulses.empty())
            return NativeOperationResult::failure({"scroll_wheel", "validation_error",
                "Wheel delta must be nonzero and between -12000 and 12000 (120 units per notch)",
                "wheel_pulses", "validation", 0});

        for (std::size_t index = 0; index < pulses.size(); ++index)
        {
            INPUT input{};
            input.type = INPUT_MOUSE;
            input.mi.dwFlags = MOUSEEVENTF_WHEEL;
            input.mi.mouseData = static_cast<DWORD>(pulses[index]);
            SetLastError(ERROR_SUCCESS);
            if (SendInput(1, &input, sizeof(INPUT)) != 1)
                return NativeOperationResult::failure({"scroll_wheel", "system_error",
                    "Generating mouse-wheel input failed", "SendInput", "win32", GetLastError()});

            // Give Chromium/Electron a chance to handle each discrete notch
            // instead of submitting one giant wheel event.
            if (index + 1 < pulses.size()) Sleep(interval_ms);
        }
        return NativeOperationResult::success(std::monostate{});
    }
}
