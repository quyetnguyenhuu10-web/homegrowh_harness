#include "workspace_access.h"
#include "error/error.shared_leaf.h"
#include <Sddl.h>
#include <Aclapi.h>
#include <memory>
#include <utility>
namespace account_sandbox::detail
{
namespace
{
struct workspace_handle
{
    HANDLE value = nullptr;
    workspace_handle() = default;
    explicit workspace_handle(HANDLE raw) : value(raw) {}
    workspace_handle(const workspace_handle&) = delete;
    workspace_handle& operator=(const workspace_handle&) = delete;
    workspace_handle(workspace_handle&& other) noexcept : value(std::exchange(other.value, nullptr)) {}
    workspace_handle& operator=(workspace_handle&& other) noexcept
    {
        if (this != &other)
        {
            if (value && value != INVALID_HANDLE_VALUE && !CloseHandle(value))
                record_cleanup("CloseHandle", GetLastError());
            value = std::exchange(other.value, nullptr);
        }
        return *this;
    }
    ~workspace_handle()
    {
        if (value && value != INVALID_HANDLE_VALUE && !CloseHandle(value))
            record_cleanup("CloseHandle", GetLastError());
    }
    [[nodiscard]] HANDLE get() const { return value; }
    explicit operator bool() const { return value && value != INVALID_HANDLE_VALUE; }
};
struct workspace_local_alloc
{
    void* ptr = nullptr;
    explicit workspace_local_alloc(void* raw = nullptr) : ptr(raw) {}
    workspace_local_alloc(const workspace_local_alloc&) = delete;
    workspace_local_alloc& operator=(const workspace_local_alloc&) = delete;
    ~workspace_local_alloc()
    {
        if (ptr && LocalFree(ptr)) record_cleanup("LocalFree", GetLastError());
    }
};
}
struct workspace_access_state
{
    std::filesystem::path path;
    workspace_handle directory;
    workspace_local_alloc descriptor;
    workspace_local_alloc label_descriptor;
    PACL old_dacl = nullptr;
    PACL old_sacl = nullptr;
    bool changed_dacl = false;
    bool changed_sacl = false;
    bool persistent = false;
    void restore() noexcept
    {
        if (changed_sacl)
        {
            record_cleanup("SetNamedSecurityInfoW(restore workspace label)",
                SetNamedSecurityInfoW(path.wstring().data(), SE_FILE_OBJECT,
                LABEL_SECURITY_INFORMATION, nullptr, nullptr, nullptr, old_sacl));
            changed_sacl = false;
        }
        if (changed_dacl)
        {
            record_cleanup("SetSecurityInfo(restore workspace ACL)",
                SetSecurityInfo(directory.get(), SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION, nullptr, nullptr, old_dacl, nullptr));
            changed_dacl = false;
        }
    }
    workspace_access_state(const std::filesystem::path& root, const std::wstring& user_sid,
        const std::wstring& restriction_sid, bool low_integrity = true,
        bool persist_acls = false)
        : path(root), persistent(persist_acls)
    {
        // Unlike the initial disposable-only proof, Codex grants an
        // inheritable ACE to an existing populated writable root.
        // Never allow a volume root to become writable.
        if (!std::filesystem::is_directory(path) ||
            path == path.root_path() || path.parent_path() == path)
            invalid("Workspace must be a directory below a volume root");
        // Constructor failures must not leave an ACL modification
        // behind: use a guard that restores on every exceptional exit.
        struct rollback_guard
        {
            workspace_access_state* owner;
            bool armed = true;
            ~rollback_guard() { if (armed) owner->restore(); }
        } rollback{this};
        directory = workspace_handle(CreateFileW(path.c_str(),
            READ_CONTROL | WRITE_DAC,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            nullptr, OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS, nullptr));
        if (!directory) fail("CreateFileW(workspace ACL handle)");
        auto err = GetSecurityInfo(directory.get(), SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            nullptr, nullptr, &old_dacl, nullptr,
            reinterpret_cast<PSECURITY_DESCRIPTOR*>(&descriptor.ptr));
        if (err) throw failure("GetSecurityInfo(workspace DACL)", err, path);
        if (low_integrity)
        {
            err = GetNamedSecurityInfoW(path.wstring().data(), SE_FILE_OBJECT,
                LABEL_SECURITY_INFORMATION, nullptr, nullptr, nullptr,
                &old_sacl,
                reinterpret_cast<PSECURITY_DESCRIPTOR*>(&label_descriptor.ptr));
            if (err) throw failure("GetNamedSecurityInfoW(workspace label)", err, path);
        }

        PSID raw_user = nullptr;
        if (!ConvertStringSidToSidW(user_sid.c_str(), &raw_user))
            fail("ConvertStringSidToSidW");
        workspace_local_alloc user{raw_user};
        PSID raw_restricted = nullptr;
        if (!ConvertStringSidToSidW(restriction_sid.c_str(), &raw_restricted))
            fail("ConvertStringSidToSidW");
        workspace_local_alloc restricted{raw_restricted};
        const auto has_required_ace = [&](PSID principal) {
            if (!old_dacl) return false;
            constexpr DWORD needed = FILE_GENERIC_READ | FILE_GENERIC_WRITE |
                FILE_GENERIC_EXECUTE | DELETE;
            for (DWORD i = 0; i < old_dacl->AceCount; ++i)
            {
                void* raw = nullptr;
                if (!GetAce(old_dacl, i, &raw)) fail("GetAce(workspace)", path);
                const auto* header = static_cast<const ACE_HEADER*>(raw);
                if (header->AceType != ACCESS_ALLOWED_ACE_TYPE ||
                    (header->AceFlags & INHERIT_ONLY_ACE)) continue;
                const auto* ace = static_cast<const ACCESS_ALLOWED_ACE*>(raw);
                if (EqualSid(const_cast<DWORD*>(&ace->SidStart), principal) &&
                    (ace->Mask & needed) == needed &&
                    !(ace->Mask & FILE_DELETE_CHILD) &&
                    (header->AceFlags & (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE)) ==
                        (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE))
                    return true;
            }
            return false;
        };
        if (persistent && !low_integrity &&
            has_required_ace(user.ptr) && has_required_ace(restricted.ptr))
        {
            rollback.armed = false;
            return;
        }
        EXPLICIT_ACCESSW entries[2]{};
        for (int i = 0; i != 2; ++i)
        {
            // Mirror Codex acl.rs WRITE_ALLOW_MASK. FILE_DELETE_CHILD
            // on a parent bypasses DELETE denial on a protected child.
            entries[i].grfAccessPermissions = FILE_GENERIC_READ | FILE_GENERIC_WRITE |
                FILE_GENERIC_EXECUTE | DELETE;
            entries[i].grfAccessMode = persistent ? SET_ACCESS : GRANT_ACCESS;
            entries[i].grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
            entries[i].Trustee.TrusteeForm = TRUSTEE_IS_SID;
            entries[i].Trustee.TrusteeType = TRUSTEE_IS_USER;
            entries[i].Trustee.ptstrName = static_cast<LPWSTR>(i ? restricted.ptr : user.ptr);
        }
        PACL acl = nullptr;
        err = SetEntriesInAclW(2, entries, old_dacl, &acl);
        if (err) throw failure("SetEntriesInAclW", err, path);
        workspace_local_alloc new_acl{acl};
        err = SetSecurityInfo(directory.get(), SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION, nullptr, nullptr, acl, nullptr);
        if (err) throw failure("SetSecurityInfo(workspace DACL)", err, path);
        changed_dacl = true;

        if (low_integrity)
        {
            PSECURITY_DESCRIPTOR low_raw = nullptr;
            if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
                L"S:(ML;OICI;NW;;;LW)", SDDL_REVISION_1, &low_raw, nullptr))
                fail("ConvertStringSecurityDescriptorToSecurityDescriptorW(low)");
            workspace_local_alloc low{low_raw};
            BOOL present = FALSE, defaulted = FALSE;
            PACL low_sacl = nullptr;
            if (!GetSecurityDescriptorSacl(low_raw, &present, &low_sacl, &defaulted) || !present)
                fail("GetSecurityDescriptorSacl(low)");
            err = SetNamedSecurityInfoW(path.wstring().data(), SE_FILE_OBJECT,
                LABEL_SECURITY_INFORMATION, nullptr, nullptr, nullptr, low_sacl);
            if (err) throw failure("SetNamedSecurityInfoW(low integrity)", err, path);
            changed_sacl = true;
        }
        rollback.armed = false;
    }
    ~workspace_access_state()
    {
        // Ephemeral runs restore their ACL. Codex-style persisted
        // capabilities retain their root ACE for future launches.
        if (!persistent) restore();
    }
};

workspace_access::workspace_access(const std::filesystem::path& root, const std::wstring& user, const std::wstring& capability, bool low, bool persist)
    : state_(std::make_unique<workspace_access_state>(root, user, capability, low, persist)) {}
workspace_access::~workspace_access() = default;
}
