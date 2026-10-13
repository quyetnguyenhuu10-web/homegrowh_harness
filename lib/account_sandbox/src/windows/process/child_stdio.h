#pragma once
#include "windows/resource.h"
#include <array>
#include <string>

namespace account_sandbox::detail
{
    struct child_stdio final
    {
        std::array<handle, 4> handles;
        explicit child_stdio(const std::array<std::wstring, 4>& names);
    };
}
