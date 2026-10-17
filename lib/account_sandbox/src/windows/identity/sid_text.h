#pragma once
#include <Windows.h>
#include <string>

namespace account_sandbox::detail
{
std::wstring sid_text(PSID sid);
}
