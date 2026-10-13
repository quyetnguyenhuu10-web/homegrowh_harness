#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <account_sandbox>
#include "error/error.h"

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

namespace account_sandbox::provisioning
{
    using namespace detail;
    namespace
    {
        void require(bool success, const char* operation, DWORD code);
        void valid_local_name(const std::wstring& name)
        {
            if (name.empty() || name.size() > 20 ||
                name.find_first_of(L"\\/[]:;|=,+*?<>\"@") != std::wstring::npos)
                invalid("Invalid local sandbox account name");
        }
        bool account_exists_operation(const std::wstring& user_name)
        {
            valid_local_name(user_name);
            LPBYTE buffer = nullptr;
            const NET_API_STATUS status = NetUserGetInfo(nullptr, user_name.c_str(), 1, &buffer);
            if (buffer) record_cleanup("NetApiBufferFree(user info)", NetApiBufferFree(buffer), "netapi");
            if (status == NERR_UserNotFound) return false;
            require(status == NERR_Success, "NetUserGetInfo", status);
            return true;
        }
        // Require a non-administrator token; group membership is checked
        // independently to avoid UAC filtered-token false negatives.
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
            require(status == NERR_Success, "NetUserGetLocalGroups", status);
            const auto* groups = reinterpret_cast<LOCALGROUP_USERS_INFO_0*>(buffer);
            for (DWORD i = 0; i < entries; ++i)
                if (_wcsicmp(groups[i].lgrui0_name, group_name.c_str()) == 0)
                    invalid("Sandbox account belongs to Administrators");
        }
        void require(bool success, const char* operation, DWORD code)
        {
            if (!success)
                throw failure(operation, code);
        }
        struct local_free
        {
            void* data = nullptr;
            explicit local_free(void* ptr = nullptr) : data(ptr) {}
            local_free(const local_free&) = delete;
            local_free& operator=(const local_free&) = delete;
            ~local_free() { if (data && LocalFree(data)) record_cleanup("LocalFree(provisioning)", GetLastError()); }
        };
        struct owned_handle
        {
            HANDLE value = INVALID_HANDLE_VALUE;
            explicit owned_handle(HANDLE h) : value(h) {}
            owned_handle(const owned_handle&) = delete;
            owned_handle& operator=(const owned_handle&) = delete;
            ~owned_handle()
            {
                if (value && value != INVALID_HANDLE_VALUE && !CloseHandle(value)) record_cleanup("CloseHandle(provisioning)", GetLastError());
            }
        };
        local_free sid_from_string(const std::wstring& text)
        {
            PSID value = nullptr;
            if (!ConvertStringSidToSidW(text.c_str(), &value)) fail("ConvertStringSidToSidW");
            return local_free{value};
        }
        bool allowed_rx(PACL dacl, PSID sid)
        {
            if (!dacl) return true;
            constexpr DWORD mask = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
            GENERIC_MAPPING mapping{FILE_GENERIC_READ, FILE_GENERIC_WRITE,
                FILE_GENERIC_EXECUTE, FILE_ALL_ACCESS};
            for (DWORD i = 0; i < dacl->AceCount; ++i)
            {
                void* raw = nullptr;
                if (!GetAce(dacl, i, &raw)) fail("GetAce(read root)");
                auto* header = static_cast<ACE_HEADER*>(raw);
                if (header->AceType != ACCESS_ALLOWED_ACE_TYPE ||
                    (header->AceFlags & INHERIT_ONLY_ACE)) continue;
                auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
                if (!EqualSid(&ace->SidStart, sid)) continue;
                DWORD access = ace->Mask;
                MapGenericMask(&access, &mapping);
                if ((access & mask) == mask) return true;
            }
            return false;
        }
        bool has_read_deny(PACL dacl)
        {
            if (!dacl) return false;
            constexpr DWORD mask = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
            for (DWORD i = 0; i < dacl->AceCount; ++i)
            {
                void* raw = nullptr;
                if (!GetAce(dacl, i, &raw)) fail("GetAce(read deny)");
                const auto* header = static_cast<const ACE_HEADER*>(raw);
                if (header->AceType != ACCESS_DENIED_ACE_TYPE ||
                    (header->AceFlags & INHERIT_ONLY_ACE)) continue;
                const auto* ace = static_cast<const ACCESS_DENIED_ACE*>(raw);
                if (ace->Mask & (mask | GENERIC_READ | GENERIC_EXECUTE |
                    GENERIC_ALL)) return true;
            }
            return false;
        }
    }

    void require_elevated()
    {
        error_boundary([&] {
            HANDLE token = nullptr;
            if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token))
                fail("OpenProcessToken(account setup)");
            owned_handle current(token);
            TOKEN_ELEVATION elevation{};
            DWORD count = 0;
            if (!GetTokenInformation(token, TokenElevation, &elevation,
                sizeof(elevation), &count))
                fail("GetTokenInformation(TokenElevation)");
            if (!elevation.TokenIsElevated)
                invalid("Sandbox account setup requires an elevated Administrator process");
        });
    }

    bool account_exists(const std::wstring& user_name)
    { return error_boundary([&] { return account_exists_operation(user_name); }); }

    std::wstring generate_password()
    {
        return error_boundary([&] {
            std::array<unsigned char, 32> bytes{};
            const auto status = BCryptGenRandom(nullptr, bytes.data(),
                static_cast<ULONG>(bytes.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG);
            if (!BCRYPT_SUCCESS(status)) nt_fail("BCryptGenRandom(setup password)", status);
            constexpr wchar_t hex[] = L"0123456789abcdef";
            std::wstring password = L"Hh1!";
            for (const auto byte : bytes)
            {
                password.push_back(hex[byte >> 4]);
                password.push_back(hex[byte & 15]);
            }
            SecureZeroMemory(bytes.data(), bytes.size());
            return password;
        });
    }

    bool ensure_local_account(const std::wstring& user_name, const std::wstring& password)
    {
        return error_boundary([&] {
            valid_local_name(user_name);
            if (password.empty()) invalid("Sandbox account password is required");
            const bool existed = account_exists_operation(user_name);
            if (!existed)
            {
                USER_INFO_1 info{};
                info.usri1_name = const_cast<LPWSTR>(user_name.c_str());
                info.usri1_password = const_cast<LPWSTR>(password.c_str());
                info.usri1_priv = USER_PRIV_USER;
                info.usri1_flags = UF_SCRIPT | UF_PASSWD_CANT_CHANGE;
                DWORD parameter = 0;
                const NET_API_STATUS status = NetUserAdd(nullptr, 1,
                    reinterpret_cast<LPBYTE>(&info), &parameter);
                require(status == NERR_Success, "NetUserAdd(sandbox account)", status);
            }
            verify_local_user(user_name, password);
            return !existed;
        });
    }

    void reset_local_account_password(const std::wstring& user_name, const std::wstring& new_password)
    {
        error_boundary([&] {
            valid_local_name(user_name);
            if (new_password.empty()) invalid("Sandbox account password is required");
            if (!account_exists_operation(user_name))
                invalid("Cannot reset a sandbox account that does not exist");
            USER_INFO_1003 info{};
            info.usri1003_password = const_cast<LPWSTR>(new_password.c_str());
            DWORD parameter = 0;
            const NET_API_STATUS status = NetUserSetInfo(nullptr, user_name.c_str(), 1003,
                reinterpret_cast<LPBYTE>(&info), &parameter);
            require(status == NERR_Success, "NetUserSetInfo(sandbox account password)", status);
            verify_local_user(user_name, new_password);
        });
    }

    static void ensure_sandbox_users_group_operation(const std::wstring& group_name)
    {
        if (group_name.empty()) invalid("Empty sandbox group");
        LOCALGROUP_INFO_1 info{};
        info.lgrpi1_name = const_cast<LPWSTR>(group_name.c_str());
        info.lgrpi1_comment = const_cast<LPWSTR>(L"Homegrowh isolated sandbox accounts");
        DWORD parameter = 0;
        const NET_API_STATUS status = NetLocalGroupAdd(nullptr, 1,
            reinterpret_cast<LPBYTE>(&info), &parameter);
        require(status == NERR_Success || status == NERR_GroupExists ||
            status == ERROR_ALIAS_EXISTS,
            "NetLocalGroupAdd", status);
    }

    static void ensure_sandbox_user_membership_operation(const std::wstring& group_name,
        const std::wstring& user_name)
    {
        if (group_name.empty() || user_name.empty())
            invalid("Empty local group or sandbox user");
        LOCALGROUP_MEMBERS_INFO_3 member{};
        member.lgrmi3_domainandname = const_cast<LPWSTR>(user_name.c_str());
        const NET_API_STATUS status = NetLocalGroupAddMembers(nullptr,
            group_name.c_str(), 3, reinterpret_cast<LPBYTE>(&member), 1);
        require(status == NERR_Success || status == ERROR_MEMBER_IN_ALIAS,
            "NetLocalGroupAddMembers", status);
    }

    static std::wstring lookup_group_sid_operation(const std::wstring& group_name)
    {
        DWORD sid_size = 0, domain_size = 0;
        SID_NAME_USE use{};
        if (LookupAccountNameW(nullptr, group_name.c_str(), nullptr, &sid_size,
            nullptr, &domain_size, &use) || GetLastError() != ERROR_INSUFFICIENT_BUFFER || !sid_size)
            fail("LookupAccountNameW(group size)");
        std::vector<unsigned char> sid(sid_size);
        std::wstring domain(domain_size, L'\0');
        if (!LookupAccountNameW(nullptr, group_name.c_str(), sid.data(),
            &sid_size, domain.data(), &domain_size, &use)) fail("LookupAccountNameW(group)");
        if (use != SidTypeAlias && use != SidTypeGroup) invalid("Resolved SID is not a group");
        LPWSTR string_sid = nullptr;
        if (!ConvertSidToStringSidW(sid.data(), &string_sid)) fail("ConvertSidToStringSidW");
        local_free allocated(string_sid);
        return string_sid;
    }

    static bool ensure_read_execute_root_operation(const std::filesystem::path& root,
        const std::wstring& sandbox_group_sid)
    {
        auto group = sid_from_string(sandbox_group_sid);
        auto users = sid_from_string(L"S-1-5-32-545");
        auto authenticated = sid_from_string(L"S-1-5-11");
        auto everyone = sid_from_string(L"S-1-1-0");
        owned_handle directory(CreateFileW(root.c_str(), READ_CONTROL,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
            OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr));
        require(directory.value != INVALID_HANDLE_VALUE, "CreateFileW(read root)",
            GetLastError());
        PSECURITY_DESCRIPTOR sd = nullptr;
        PACL old_acl = nullptr;
        const DWORD read_code = GetSecurityInfo(directory.value, SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION, nullptr, nullptr, &old_acl, nullptr, &sd);
        require(read_code == ERROR_SUCCESS, "GetSecurityInfo(read root)", read_code);
        local_free old_descriptor(sd);
        // Match Codex apply_read_acls: avoid touching already-readable roots.
        if (allowed_rx(old_acl, group.data) ||
            allowed_rx(old_acl, users.data) ||
            allowed_rx(old_acl, authenticated.data) ||
            allowed_rx(old_acl, everyone.data)) return false;
        // Codex acl.rs preserves explicit read-deny entries when provisioning.
        if (has_read_deny(old_acl))
            invalid("Read root has an explicit deny ACE; not overriding it");
        EXPLICIT_ACCESSW entry{};
        entry.grfAccessPermissions = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
        entry.grfAccessMode = GRANT_ACCESS;
        entry.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
        entry.Trustee.TrusteeForm = TRUSTEE_IS_SID;
        entry.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
        entry.Trustee.ptstrName = static_cast<LPWSTR>(group.data);
        PACL next = nullptr;
        const DWORD acl_code = SetEntriesInAclW(1, &entry, old_acl, &next);
        require(acl_code == ERROR_SUCCESS, "SetEntriesInAclW(read root)", acl_code);
        local_free created(next);
        owned_handle writable(CreateFileW(root.c_str(), READ_CONTROL | WRITE_DAC,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
            OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr));
        require(writable.value != INVALID_HANDLE_VALUE,
            "CreateFileW(read-root ACL write)", GetLastError());
        const DWORD write_code = SetSecurityInfo(writable.value, SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION, nullptr, nullptr, next, nullptr);
        require(write_code == ERROR_SUCCESS, "SetSecurityInfo(read root)", write_code);
        return true;
    }
    void ensure_sandbox_users_group(const std::wstring& group_name)
    { error_boundary([&]{ ensure_sandbox_users_group_operation(group_name); }); }
    void ensure_sandbox_user_membership(const std::wstring& group_name, const std::wstring& user_name)
    { error_boundary([&]{ ensure_sandbox_user_membership_operation(group_name, user_name); }); }
    std::wstring lookup_group_sid(const std::wstring& group_name)
    { return error_boundary([&]{ return lookup_group_sid_operation(group_name); }); }
    bool ensure_read_execute_root(const std::filesystem::path& root, const std::wstring& sandbox_group_sid)
    { return error_boundary([&]{ return ensure_read_execute_root_operation(root, sandbox_group_sid); }); }
}
