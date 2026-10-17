#pragma once
#include <Windows.h>
#include <string>

namespace account_sandbox::detail
{
std::wstring token_user_sid(HANDLE token);
}
