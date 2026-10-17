#pragma once
#include <Windows.h>
#include <cstddef>
#include <vector>

namespace account_sandbox::detail
{
std::vector<std::byte> token_information(HANDLE token, TOKEN_INFORMATION_CLASS type);
}
