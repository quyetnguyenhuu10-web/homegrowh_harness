#include "ensure_read_execute_root_operation.h"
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
    namespace {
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
bool ensure_read_execute_root_operation(const std::filesystem::path& root,
        const std::wstring& sandbox_group_sid)
    {
        auto group = sid_from_string(sandbox_group_sid);
        auto users = sid_from_string(L"S-1-5-32-545");
        auto authenticated = sid_from_string(L"S-1-5-11");
        auto everyone = sid_from_string(L"S-1-1-0");
        owned_handle directory(CreateFileW(root.c_str(), READ_CONTROL,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
            OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr));
        if (directory.value == INVALID_HANDLE_VALUE)
            throw failure("CreateFileW(read root)", GetLastError());
        PSECURITY_DESCRIPTOR sd = nullptr;
        PACL old_acl = nullptr;
        const DWORD read_code = GetSecurityInfo(directory.value, SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION, nullptr, nullptr, &old_acl, nullptr, &sd);
        if (read_code != ERROR_SUCCESS) throw failure("GetSecurityInfo(read root)", read_code);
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
        if (acl_code != ERROR_SUCCESS) throw failure("SetEntriesInAclW(read root)", acl_code);
        local_free created(next);
        owned_handle writable(CreateFileW(root.c_str(), READ_CONTROL | WRITE_DAC,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
            OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr));
        if (writable.value == INVALID_HANDLE_VALUE)
            throw failure("CreateFileW(read-root ACL write)", GetLastError());
        const DWORD write_code = SetSecurityInfo(writable.value, SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION, nullptr, nullptr, next, nullptr);
        if (write_code != ERROR_SUCCESS) throw failure("SetSecurityInfo(read root)", write_code);
        return true;
    }
}
