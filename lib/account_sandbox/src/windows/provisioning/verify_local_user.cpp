#include "verify_local_user.h"
#include "error/error.shared_leaf.h"
#include <Windows.h>
#include <Aclapi.h>
#include <Sddl.h>
#include <lm.h>
#include <bcrypt.h>
#include <array>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

namespace account_sandbox::provisioning::steps
{
    using namespace account_sandbox::detail;
void verify_local_user(const std::wstring& user_name, const std::wstring& password)
        {
            HANDLE token = nullptr;
            if (!LogonUserW(user_name.c_str(), L".", password.c_str(),
                LOGON32_LOGON_INTERACTIVE, LOGON32_PROVIDER_DEFAULT, &token))
                fail("LogonUserW(setup verify)");
            struct token_guard {
                HANDLE value;
                ~token_guard() { if (value && !CloseHandle(value)) record_cleanup("CloseHandle(setup token)", GetLastError()); }
            } signed_in{token};
            BYTE admin_sid[SECURITY_MAX_SID_SIZE]{};
            DWORD sid_size = sizeof(admin_sid);
            if (!CreateWellKnownSid(WinBuiltinAdministratorsSid, nullptr, admin_sid, &sid_size))
                fail("CreateWellKnownSid(Administrators)");
            DWORD group_size = 0, domain_size = 0;
            SID_NAME_USE use{};
            (void)LookupAccountSidW(nullptr, admin_sid, nullptr, &group_size,
                nullptr, &domain_size, &use);
            if (GetLastError() != ERROR_INSUFFICIENT_BUFFER)
                fail("LookupAccountSidW(Administrators size)");
            std::wstring group_name(group_size, L'\0');
            std::wstring domain(domain_size, L'\0');
            if (!LookupAccountSidW(nullptr, admin_sid, group_name.data(), &group_size,
                domain.data(), &domain_size, &use))
                fail("LookupAccountSidW(Administrators)");
            LPBYTE buffer = nullptr;
            DWORD entries = 0, total = 0;
            const NET_API_STATUS status = NetUserGetLocalGroups(nullptr, user_name.c_str(),
                0, LG_INCLUDE_INDIRECT, &buffer, MAX_PREFERRED_LENGTH, &entries, &total);
            struct freed {
                LPBYTE value;
                ~freed() {
                    if (value) record_cleanup("NetApiBufferFree(local groups)", NetApiBufferFree(value), "netapi");
                }
            } scoped{buffer};
            if (status != NERR_Success) throw failure("NetUserGetLocalGroups", status);
            const auto* groups = reinterpret_cast<LOCALGROUP_USERS_INFO_0*>(buffer);
            for (DWORD i = 0; i < entries; ++i)
                if (_wcsicmp(groups[i].lgrui0_name, group_name.c_str()) == 0)
                    invalid("Sandbox account belongs to Administrators");
        }
}
