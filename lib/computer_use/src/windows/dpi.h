#pragma once

#include "../error.h"

#include <Windows.h>
#include <string_view>

namespace computer_use::detail::windows
{
    // Scope physical pixels to this operation only. Do not mutate global
    // process DPI awareness, which belongs to the embedding application.
    class PhysicalDpi final
    {
        DPI_AWARENESS_CONTEXT previous_ = nullptr;

    public:
        explicit PhysicalDpi(std::string_view operation)
        {
            SetLastError(ERROR_SUCCESS);
            previous_ = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            if (!previous_)
                throw ErrorException(os_error(operation, "SetThreadDpiAwarenessContext",
                    GetLastError(), "win32"));
        }

        ~PhysicalDpi() noexcept
        {
            if (previous_)
                SetThreadDpiAwarenessContext(previous_);
        }

        PhysicalDpi(const PhysicalDpi&) = delete;
        PhysicalDpi& operator=(const PhysicalDpi&) = delete;
    };
}
