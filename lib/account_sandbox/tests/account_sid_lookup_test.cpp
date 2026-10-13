#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include <Sddl.h>
#include <Lmcons.h>
#include <account_sandbox>

#include <iostream>
#include <stdexcept>
#include <string>

namespace
{
    void verify_account(const std::wstring& name)
    {
        const auto sid = account_sandbox::testing::lookup_local_account_sid(name);
        PSID decoded = nullptr;
        if (!ConvertStringSidToSidW(sid.c_str(), &decoded))
            throw std::runtime_error("SID lookup produced an invalid SID");
        const bool valid = IsValidSid(decoded) != FALSE;
        LocalFree(decoded);
        if (!valid) throw std::runtime_error("SID lookup produced an invalid SID");
        std::wcout << L"LOCAL_SID_LOOKUP=PASS name=" << name << L" sid=" << sid << L'\n';
    }
}

int wmain()
{
    try
    {
        wchar_t username[UNLEN + 1]{};
        DWORD length = UNLEN + 1;
        if (!GetUserNameW(username, &length))
            throw std::runtime_error("GetUserNameW failed");
        verify_account(username);

        // Exercise the exact pre-existing separate account which previously
        // resolved as ERROR_NONE_MAPPED when passed as '.\\user'.
        wchar_t computer[MAX_COMPUTERNAME_LENGTH + 1]{};
        length = MAX_COMPUTERNAME_LENGTH + 1;
        if (!GetComputerNameW(computer, &length))
            throw std::runtime_error("GetComputerNameW failed");
        const std::wstring codex_name = L"CodexSandboxOffline";
        DWORD sid_bytes = 0, domain_chars = 0;
        SID_NAME_USE kind{};
        const auto qualified = std::wstring(computer) + L"\\" + codex_name;
        LookupAccountNameW(nullptr, qualified.c_str(), nullptr, &sid_bytes,
            nullptr, &domain_chars, &kind);
        if (sid_bytes != 0) verify_account(codex_name);

        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << "LOCAL_SID_LOOKUP=FAIL " << error.what() << '\n';
        return 1;
    }
}
