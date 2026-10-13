#pragma once
#include <account_sandbox>
#include <Windows.h>
namespace account_sandbox::detail
{
result spawn_with_restricted_token(HANDLE, const std::wstring&, const std::filesystem::path&, const std::filesystem::path&, const std::vector<std::wstring>&, DWORD, bool, testing::token_diagnostic_mode);
}
