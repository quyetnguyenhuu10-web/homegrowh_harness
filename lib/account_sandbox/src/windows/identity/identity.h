#pragma once
#include <account_sandbox>
#include "windows/resource.h"
namespace account_sandbox::detail
{
local_alloc parse_sid(const std::wstring&);
std::wstring sid_text(PSID);
std::vector<std::byte> token_information(HANDLE, TOKEN_INFORMATION_CLASS);
std::wstring token_user_sid(HANDLE);
handle current_token();
bool enabled_admin(HANDLE);
std::wstring lookup_account_sid(const account&);
std::wstring new_restriction_sid();
}
