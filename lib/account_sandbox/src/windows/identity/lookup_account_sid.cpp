#include "lookup_account_sid.h"
#include "error/error.shared_leaf.h"
#include <Sddl.h>
#include <cstddef>
#include <vector>

namespace account_sandbox::detail
{
std::wstring lookup_account_sid(const std::wstring& account_name, const std::wstring& account_domain)
{
    if (account_name.empty() || account_domain.empty())
        invalid("Sandbox account name and domain are required");
    // LookupAccountNameW does not necessarily resolve the .\user shorthand.
    // Qualify local names with the actual NetBIOS computer name.
    std::wstring domain = account_domain;
    if (domain == L".")
    {
        wchar_t computer[MAX_COMPUTERNAME_LENGTH + 1]{};
        DWORD length = MAX_COMPUTERNAME_LENGTH + 1;
        if (!GetComputerNameW(computer, &length)) fail("GetComputerNameW");
        domain.assign(computer, length);
    }
    const std::wstring name = domain + L"\\" + account_name;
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

    LPWSTR text = nullptr;
    if (!ConvertSidToStringSidW(buffer.data(), &text)) fail("ConvertSidToStringSidW");
    struct sid_text_owner
    {
        LPWSTR value;
        ~sid_text_owner()
        {
            if (value && LocalFree(value)) record_cleanup("LocalFree", GetLastError());
        }
    } scoped{text};
    return text;
}
}
