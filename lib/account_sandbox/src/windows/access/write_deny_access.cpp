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
#include "write_deny_access.h"
namespace account_sandbox::detail
{
struct write_deny_access_state
{
    std::filesystem::path path;
    handle target;
    local_alloc original_descriptor;
    PACL original_dacl = nullptr;
    bool changed = false;
    bool persistent = false;

    write_deny_access_state(const std::filesystem::path& selected_path,
        const std::wstring& capability_sid, bool persist)
        : path(std::filesystem::weakly_canonical(selected_path)), persistent(persist)
    {
        if (!std::filesystem::exists(path) ||
            path == path.root_path() || path.parent_path() == path)
            invalid("Invalid deny-write carveout path");
        target = handle(CreateFileW(path.c_str(), READ_CONTROL | WRITE_DAC,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr));
        if (!target) fail("CreateFileW(deny-write carveout)");
        auto code = GetSecurityInfo(target.get(), SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION, nullptr, nullptr, &original_dacl,
            nullptr, reinterpret_cast<PSECURITY_DESCRIPTOR*>(
                &original_descriptor.ptr));
        if (code) throw failure("GetSecurityInfo(deny-write)", code, path);
        auto capability = parse_sid(capability_sid);
        // An existing deny for this capability already provides
        // protection. Keep the ACL untouched in that case.
        if (original_dacl)
        {
            for (DWORD i = 0; i < original_dacl->AceCount; ++i)
            {
                void* raw = nullptr;
                if (!GetAce(original_dacl, i, &raw)) fail("GetAce(deny-write)", path);
                const auto* header = static_cast<const ACE_HEADER*>(raw);
                if (header->AceType != ACCESS_DENIED_ACE_TYPE ||
                    (header->AceFlags & INHERIT_ONLY_ACE)) continue;
                const auto* ace = static_cast<const ACCESS_DENIED_ACE*>(raw);
                constexpr DWORD denied = FILE_GENERIC_WRITE | DELETE |
                    FILE_DELETE_CHILD;
                if (EqualSid(const_cast<DWORD*>(&ace->SidStart), capability.ptr) &&
                    (ace->Mask & denied) == denied)
                    return;
            }
        }
        EXPLICIT_ACCESSW entry{};
        entry.grfAccessPermissions = FILE_GENERIC_WRITE |
            FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_WRITE_EA |
            FILE_WRITE_ATTRIBUTES | GENERIC_WRITE | DELETE |
            FILE_DELETE_CHILD;
        entry.grfAccessMode = DENY_ACCESS;
        entry.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
        entry.Trustee.TrusteeForm = TRUSTEE_IS_SID;
        entry.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
        entry.Trustee.ptstrName = static_cast<LPWSTR>(capability.ptr);
        PACL new_acl = nullptr;
        code = SetEntriesInAclW(1, &entry, original_dacl, &new_acl);
        if (code) throw failure("SetEntriesInAclW(deny-write)", code, path);
        local_alloc new_acl_owner{new_acl};
        code = SetSecurityInfo(target.get(), SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION, nullptr, nullptr, new_acl, nullptr);
        if (code) throw failure("SetSecurityInfo(deny-write)", code, path);
        changed = true;
    }
    ~write_deny_access_state()
    {
        if (changed && !persistent)
        {
            // The carveout is attached only for this invocation;
            // pre-existing ACLs remain owned by the user.
            record_cleanup("SetSecurityInfo(restore deny-write)", SetSecurityInfo(target.get(), SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION, nullptr, nullptr,
                original_dacl, nullptr));
        }
    }

};

write_deny_access::write_deny_access(const std::filesystem::path& path, const std::wstring& capability, bool persistent)
    : state_(std::make_unique<write_deny_access_state>(path, capability, persistent)) {}
write_deny_access::~write_deny_access() = default;
}
