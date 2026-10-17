#include "token.h"
#include "error/error.shared_leaf.h"
#include <Sddl.h>
#include <Aclapi.h>
#include <array>
#include <vector>
#include <utility>
namespace account_sandbox::detail
{
namespace
{
    struct token_local_alloc
    {
        void* ptr;
        explicit token_local_alloc(void* value) : ptr(value) {}
        token_local_alloc(const token_local_alloc&) = delete;
        token_local_alloc& operator=(const token_local_alloc&) = delete;
        token_local_alloc(token_local_alloc&& other) noexcept : ptr(std::exchange(other.ptr, nullptr)) {}
        ~token_local_alloc()
        {
            if (ptr && LocalFree(ptr)) record_cleanup("LocalFree", GetLastError());
        }
    };
    struct token_owned_handle
    {
        HANDLE raw = nullptr;
        explicit token_owned_handle(HANDLE value) : raw(value) {}
        token_owned_handle(const token_owned_handle&) = delete;
        token_owned_handle& operator=(const token_owned_handle&) = delete;
        ~token_owned_handle()
        {
            if (raw && raw != INVALID_HANDLE_VALUE && !CloseHandle(raw))
                record_cleanup("CloseHandle", GetLastError());
        }
        HANDLE get() const noexcept { return raw; }
        HANDLE release() noexcept { return std::exchange(raw, nullptr); }
    };
    token_local_alloc token_sid(const std::wstring& text)
    {
        PSID sid = nullptr;
        if (!ConvertStringSidToSidW(text.c_str(), &sid)) fail("ConvertStringSidToSidW");
        return token_local_alloc(sid);
    }
    std::vector<std::byte> token_data(HANDLE token, TOKEN_INFORMATION_CLASS type)
    {
        DWORD size = 0;
        if (GetTokenInformation(token, type, nullptr, 0, &size) ||
            GetLastError() != ERROR_INSUFFICIENT_BUFFER || !size)
            fail("GetTokenInformation(size)");
        std::vector<std::byte> buffer(size);
        if (!GetTokenInformation(token, type, buffer.data(), size, &size))
            fail("GetTokenInformation");
        return buffer;
    }
}

// Codex token.rs: process/thread and IPC objects belong to this logon
// session, NOT to a reusable filesystem capability or the account SID.
// OWNER RIGHTS prevents implicit WRITE_DAC for other logon sessions
// using the same local sandbox account.
void configure_codex_child_token(HANDLE token, PSID logon_sid)
{
    auto owner_rights = token_sid(L"S-1-3-4");
    EXPLICIT_ACCESSW entries[2]{};
    entries[0].grfAccessPermissions = GENERIC_ALL;
    entries[0].grfAccessMode = GRANT_ACCESS;
    entries[0].Trustee.TrusteeForm = TRUSTEE_IS_SID;
    entries[0].Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
    entries[0].Trustee.ptstrName = static_cast<LPWSTR>(logon_sid);
    entries[1].grfAccessPermissions = READ_CONTROL;
    entries[1].grfAccessMode = GRANT_ACCESS;
    entries[1].Trustee.TrusteeForm = TRUSTEE_IS_SID;
    entries[1].Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
    entries[1].Trustee.ptstrName = static_cast<LPWSTR>(owner_rights.ptr);
    PACL acl = nullptr;
    const DWORD acl_error = SetEntriesInAclW(2, entries, nullptr, &acl);
    if (acl_error != ERROR_SUCCESS)
        throw failure("SetEntriesInAclW(Codex token default DACL)", acl_error);
    token_local_alloc owned_acl{acl};
    TOKEN_DEFAULT_DACL data{};
    data.DefaultDacl = acl;
    if (!SetTokenInformation(token, TokenDefaultDacl, &data, sizeof(data)))
        fail("SetTokenInformation(Codex TokenDefaultDacl)");

    LUID luid{};
    if (!LookupPrivilegeValueW(nullptr, SE_CHANGE_NOTIFY_NAME, &luid))
        fail("LookupPrivilegeValueW(SeChangeNotifyPrivilege)");
    TOKEN_PRIVILEGES privilege{};
    privilege.PrivilegeCount = 1;
    privilege.Privileges[0].Luid = luid;
    privilege.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
    SetLastError(ERROR_SUCCESS);
    if (!AdjustTokenPrivileges(token, FALSE, &privilege, 0, nullptr, nullptr))
        fail("AdjustTokenPrivileges(SeChangeNotifyPrivilege)");
    if (GetLastError() != ERROR_SUCCESS)
        fail("AdjustTokenPrivileges(SeChangeNotifyPrivilege not assigned)");
}

HANDLE restricted_token(HANDLE original, const std::wstring& restriction_sid,
    bool low_integrity,
    testing::token_diagnostic_mode mode =
        testing::token_diagnostic_mode::original_write_restricted)
{
    auto restricting = token_sid(restriction_sid);
    std::array<SID_AND_ATTRIBUTES, 4> restrict_sids{};
    restrict_sids[0].Sid = restricting.ptr;
    // Keep the SID memory alive until CreateRestrictedToken returns.
    // local_alloc is not movable/assignable; assigning a temporary
    // would free the SID before its use (and then double-free it).
    auto os_package_sid = token_sid(L"S-1-15-2-1");
    DWORD restriction_count = 1;
    if (mode == testing::token_diagnostic_mode::full_restricted_os_package_sid)
    {
        // This SID appears on some system DLL ACLs. Including it is a
        // deliberate compatibility experiment, NOT a path allowlist.
        // It may also grant access outside the declared workspace.
        restrict_sids[1].Sid = os_package_sid.ptr;
        restriction_count = 2;
    }
    if (mode == testing::token_diagnostic_mode::codex_write_restricted ||
        mode == testing::token_diagnostic_mode::workspace_write_sid_only ||
        mode == testing::token_diagnostic_mode::workspace_write_sid_only_low_integrity)
    {
        // Codex token.rs: capabilities + account SID + logon SID +
        // Everyone. The experimental workspace-only variant instead
        // uses ONLY the capability SID, because account/Everyone ACEs
        // on arbitrary outside files satisfied WRITE_RESTRICTED.
        if (mode == testing::token_diagnostic_mode::workspace_write_sid_only ||
            mode == testing::token_diagnostic_mode::workspace_write_sid_only_low_integrity)
        {
            HANDLE token = nullptr;
            if (!CreateRestrictedToken(original,
                DISABLE_MAX_PRIVILEGE | LUA_TOKEN | WRITE_RESTRICTED,
                0, nullptr, 0, nullptr, 1, restrict_sids.data(), &token))
                fail("CreateRestrictedToken(workspace SID only)");
            token_owned_handle restricted(token);
            // Preserve Codex's process/IPC setup, but grant the
            // capability only on *new child-created objects*, not as
            // an additional broad restricting SID. No outside NTFS
            // path is modified by this token default DACL.
            const auto user_data = token_data(original, TokenUser);
            PSID user_sid = reinterpret_cast<const TOKEN_USER*>(user_data.data())->User.Sid;
            EXPLICIT_ACCESSW entries[2]{};
            for (int i = 0; i < 2; ++i)
            {
                entries[i].grfAccessPermissions = GENERIC_ALL;
                entries[i].grfAccessMode = GRANT_ACCESS;
                entries[i].Trustee.TrusteeForm = TRUSTEE_IS_SID;
                entries[i].Trustee.TrusteeType = TRUSTEE_IS_USER;
                entries[i].Trustee.ptstrName = static_cast<LPWSTR>(
                    i == 0 ? restricting.ptr : user_sid);
            }
            PACL acl = nullptr;
            const auto error = SetEntriesInAclW(2, entries, nullptr, &acl);
            if (error != ERROR_SUCCESS)
                throw failure("SetEntriesInAclW(capability token default DACL)", error);
            token_local_alloc dacl{acl};
            TOKEN_DEFAULT_DACL data{};
            data.DefaultDacl = acl;
            if (!SetTokenInformation(token, TokenDefaultDacl, &data, sizeof(data)))
                fail("SetTokenInformation(capability token default DACL)");

            if (mode == testing::token_diagnostic_mode::workspace_write_sid_only_low_integrity)
            {
                auto low_sid = token_sid(L"S-1-16-4096");
                TOKEN_MANDATORY_LABEL low_label{};
                low_label.Label.Sid = low_sid.ptr;
                low_label.Label.Attributes = SE_GROUP_INTEGRITY;
                if (!SetTokenInformation(token, TokenIntegrityLevel,
                    &low_label, sizeof(low_label) + GetLengthSid(low_sid.ptr)))
                    fail("SetTokenInformation(capability-only Low Integrity)");
            }

            // DISABLE_MAX_PRIVILEGE explicitly exempts
            // SeChangeNotifyPrivilege. Do not try to adjust the
            // restricted token: that access was denied during the
            // elevated diagnostic and is not required here.
            return restricted.release();
        }
        auto user_info = token_data(original, TokenUser);
        auto groups_info = token_data(original, TokenGroups);
        const auto* groups = reinterpret_cast<const TOKEN_GROUPS*>(groups_info.data());
        PSID logon_sid = nullptr;
        for (DWORD index = 0; index < groups->GroupCount; ++index)
            if ((groups->Groups[index].Attributes & SE_GROUP_LOGON_ID) == SE_GROUP_LOGON_ID)
            {
                logon_sid = groups->Groups[index].Sid;
                break;
            }
        if (!logon_sid) invalid("Codex diagnostic: logon SID is missing");
        auto everyone = token_sid(L"S-1-1-0");
        restrict_sids[1].Sid = reinterpret_cast<TOKEN_USER*>(user_info.data())->User.Sid;
        restrict_sids[2].Sid = logon_sid;
        restrict_sids[3].Sid = everyone.ptr;
        restriction_count = 4;
        HANDLE token = nullptr;
        if (!CreateRestrictedToken(original,
            DISABLE_MAX_PRIVILEGE | LUA_TOKEN | WRITE_RESTRICTED,
            0, nullptr, 0, nullptr,
            restriction_count, restrict_sids.data(), &token))
            fail("CreateRestrictedToken(Codex diagnostic)");
        token_owned_handle restricted(token);
        if (!IsTokenRestricted(restricted.get()))
            invalid("Codex diagnostic: restricted SIDs missing");
        configure_codex_child_token(restricted.get(), logon_sid);
        return restricted.release();
    }
    const DWORD flags = DISABLE_MAX_PRIVILEGE |
        (mode == testing::token_diagnostic_mode::original_write_restricted
            ? WRITE_RESTRICTED : 0);
    HANDLE token = nullptr;
    if (!CreateRestrictedToken(original, flags, 0, nullptr, 0, nullptr,
        restriction_count, restrict_sids.data(), &token)) fail("CreateRestrictedToken");
    token_owned_handle value(token);
    if (!IsTokenRestricted(token)) invalid("Restricted SID missing from token");
    // The full-restriction account-only experiment needs an account-
    // owned default DACL to create process/IPC objects. Do not place
    // the capability on any real C:/D: filesystem object here.
    if (mode == testing::token_diagnostic_mode::full_restricted)
    {
        const auto user_info = token_data(original, TokenUser);
        const auto user_sid = reinterpret_cast<const TOKEN_USER*>(
            user_info.data())->User.Sid;
        EXPLICIT_ACCESSW entries[2]{};
        for (int i = 0; i < 2; ++i)
        {
            entries[i].grfAccessPermissions = GENERIC_ALL;
            entries[i].grfAccessMode = GRANT_ACCESS;
            entries[i].Trustee.TrusteeForm = TRUSTEE_IS_SID;
            entries[i].Trustee.TrusteeType = TRUSTEE_IS_USER;
            entries[i].Trustee.ptstrName = static_cast<LPWSTR>(
                i == 0 ? user_sid : restricting.ptr);
        }
        PACL acl = nullptr;
        const DWORD status = SetEntriesInAclW(2, entries, nullptr, &acl);
        if (status) throw failure("SetEntriesInAclW(full token default)", status);
        token_local_alloc guard{acl};
        TOKEN_DEFAULT_DACL data{};
        data.DefaultDacl = acl;
        if (!SetTokenInformation(token, TokenDefaultDacl, &data, sizeof(data)))
            fail("SetTokenInformation(full token default)");
    }
    if (low_integrity)
    {
        auto low = token_sid(L"S-1-16-4096");
        TOKEN_MANDATORY_LABEL label{};
        label.Label.Sid = low.ptr;
        label.Label.Attributes = SE_GROUP_INTEGRITY;
        if (!SetTokenInformation(token, TokenIntegrityLevel, &label,
            sizeof(label) + GetLengthSid(low.ptr))) fail("SetTokenInformation(LowIntegrity)");
    }
    return value.release();
}
}
