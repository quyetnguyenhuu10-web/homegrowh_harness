#pragma once
#include <account_sandbox>
#include "windows/resource.h"
namespace account_sandbox::detail
{
handle restricted_token(HANDLE, const std::wstring&, bool, testing::token_diagnostic_mode);
}
