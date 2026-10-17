#pragma once
#include <Windows.h>

namespace account_sandbox::detail
{
bool enabled_admin(HANDLE token);
}
