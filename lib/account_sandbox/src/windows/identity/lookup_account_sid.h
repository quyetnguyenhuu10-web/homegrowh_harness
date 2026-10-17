#pragma once
#include <string>

namespace account_sandbox::detail
{
std::wstring lookup_account_sid(const std::wstring& name, const std::wstring& domain);
}
