#pragma once
#include <string>
#include <string_view>

namespace account_sandbox::detail
{
    std::string utf8(std::wstring_view);
    std::wstring wide(std::string_view);
}
