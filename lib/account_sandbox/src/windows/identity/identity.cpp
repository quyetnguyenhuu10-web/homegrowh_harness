#include <account_sandbox>
#include "error/error.h"
#include "windows/resource.h"
#include "windows/identity/identity.h"
#include <Sddl.h>
#include <Aclapi.h>
#include <bcrypt.h>
#include <array>
#include <fstream>
#include <sstream>
#include <iomanip>
#include <cstring>
#include <memory>
#include <vector>

namespace account_sandbox::detail
{
local_alloc parse_sid(const std::wstring& text)
{
    PSID sid = nullptr;
    if (!ConvertStringSidToSidW(text.c_str(), &sid)) fail("ConvertStringSidToSidW");
    return local_alloc(sid);
}

std::wstring sid_text(PSID sid)
{
    LPWSTR value = nullptr;
    if (!ConvertSidToStringSidW(sid, &value)) fail("ConvertSidToStringSidW");
    local_alloc scoped{value};
    return value;
}

std::vector<std::byte> token_information(HANDLE token, TOKEN_INFORMATION_CLASS type)
{
    DWORD size = 0;
    if (GetTokenInformation(token, type, nullptr, 0, &size) ||
        GetLastError() != ERROR_INSUFFICIENT_BUFFER || !size) fail("GetTokenInformation(size)");
    std::vector<std::byte> buffer(size);
    if (!GetTokenInformation(token, type, buffer.data(), size, &size))
        fail("GetTokenInformation");
    return buffer;
}

std::wstring token_user_sid(HANDLE token)
{
    auto data = token_information(token, TokenUser);
    return sid_text(reinterpret_cast<TOKEN_USER*>(data.data())->User.Sid);
}

handle current_token()
{
    HANDLE raw = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE |
        TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_DEFAULT |
        TOKEN_ADJUST_PRIVILEGES, &raw)) fail("OpenProcessToken");
    return handle(raw);
}

bool enabled_admin(HANDLE token)
{
    auto data = token_information(token, TokenGroups);
    const auto* groups = reinterpret_cast<const TOKEN_GROUPS*>(data.data());
    for (DWORD i = 0; i < groups->GroupCount; ++i)
    {
        const auto& g = groups->Groups[i];
        if (IsWellKnownSid(g.Sid, WinBuiltinAdministratorsSid)
            && (g.Attributes & SE_GROUP_ENABLED) != 0) return true;
    }
    return false;
}

std::wstring lookup_account_sid(const account& user)
{
    if (user.name.empty() || user.domain.empty())
        invalid("Sandbox account name and domain are required");
    // LookupAccountNameW on Windows does not necessarily resolve the
    // '.\\user' shorthand (ERROR_NONE_MAPPED / 1332), even though
    // CreateProcessWithLogonW expects '.' for a local-account domain.
    // Qualify local names using the real NetBIOS computer name instead.
    std::wstring domain = user.domain;
    if (domain == L".")
    {
        wchar_t computer[MAX_COMPUTERNAME_LENGTH + 1]{};
        DWORD length = MAX_COMPUTERNAME_LENGTH + 1;
        if (!GetComputerNameW(computer, &length)) fail("GetComputerNameW");
        domain.assign(computer, length);
    }
    const std::wstring name = domain + L"\\" + user.name;
    DWORD sid_size = 0, domain_size = 0;
    SID_NAME_USE kind{};
    if (LookupAccountNameW(nullptr, name.c_str(), nullptr, &sid_size,
        nullptr, &domain_size, &kind) || GetLastError() != ERROR_INSUFFICIENT_BUFFER || !sid_size)
        fail("LookupAccountNameW(size)");
    std::vector<std::byte> buffer(sid_size);
    std::wstring referenced_domain(domain_size, L'\0');
    if (!LookupAccountNameW(nullptr, name.c_str(), buffer.data(), &sid_size,
        referenced_domain.data(), &domain_size, &kind)) fail("LookupAccountNameW");
    if (kind != SidTypeUser) invalid("Sandbox account must be a user");
    return sid_text(buffer.data());
}

std::wstring new_restriction_sid()
{
    std::array<ULONG, 4> random{};
    const auto status = BCryptGenRandom(nullptr, reinterpret_cast<PUCHAR>(random.data()),
        sizeof(random), BCRYPT_USE_SYSTEM_PREFERRED_RNG);
    if (status < 0) nt_fail("BCryptGenRandom(capability)", status);
    SID_IDENTIFIER_AUTHORITY nt = SECURITY_NT_AUTHORITY;
    PSID p = nullptr;
    if (!AllocateAndInitializeSid(&nt, 5, SECURITY_NT_NON_UNIQUE, random[0],
        random[1], random[2], random[3], 0, 0, 0, &p)) fail("AllocateAndInitializeSid");
    struct sid_owner { PSID value; ~sid_owner() { FreeSid(value); } } owned{p};
    const std::wstring text = sid_text(p);
    return text;
}

}
