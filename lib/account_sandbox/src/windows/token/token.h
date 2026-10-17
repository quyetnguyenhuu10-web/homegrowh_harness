#pragma once
#include "error/error.shared_leaf.h"
namespace account_sandbox::detail
{
HANDLE restricted_token(HANDLE, const std::wstring&, bool, testing::token_diagnostic_mode);
}
