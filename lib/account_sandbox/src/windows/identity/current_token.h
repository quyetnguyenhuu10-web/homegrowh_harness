#pragma once
#include <Windows.h>

namespace account_sandbox::detail
{
// Caller owns the returned token and releases it with CloseHandle.
HANDLE current_token();
}
