#include "new_restriction_sid.h"
#include "error/error.shared_leaf.h"
#include <Sddl.h>
#include <bcrypt.h>
#include <array>

namespace account_sandbox::detail
{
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

    LPWSTR text = nullptr;
    if (!ConvertSidToStringSidW(p, &text)) fail("ConvertSidToStringSidW");
    struct sid_text_owner
    {
        LPWSTR value;
        ~sid_text_owner()
        {
            if (value && LocalFree(value)) record_cleanup("LocalFree", GetLastError());
        }
    } text_owner{text};
    return text;
}
}
