#pragma once
#include <Windows.h>
#include <string>

namespace account_sandbox::detail
{
// Caller owns the returned SID and releases it with LocalFree.
PSID parse_sid(const std::wstring& text);
}
