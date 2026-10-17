#include "fixture_deny_write.h"
#include "error/error.shared_leaf.h"
#include <Sddl.h>
#include <Aclapi.h>
#include <memory>
namespace account_sandbox::detail
{
namespace
{
    // Resource ownership is local to this leaf; it does not depend on
    // another leaf's handle or SID helpers.
    struct fixture_local_alloc
    {
        void* ptr = nullptr;
        explicit fixture_local_alloc(void* value = nullptr) : ptr(value) {}
        fixture_local_alloc(const fixture_local_alloc&) = delete;
        fixture_local_alloc& operator=(const fixture_local_alloc&) = delete;
        ~fixture_local_alloc()
        {
            if (ptr && LocalFree(ptr)) record_cleanup("LocalFree", GetLastError());
        }
    };
}

struct fixture_deny_write_state
{
    std::filesystem::path path;
    fixture_local_alloc descriptor;
    PACL old_dacl = nullptr;
    bool changed = false;

    fixture_deny_write_state(const std::filesystem::path& workspace,
        const std::filesystem::path& outside, const std::wstring& capability_sid)
        : path(outside)
    {
        // Hard stop: only permit ACL diagnostics on a freshly created
        // sibling named 'outside' within our unique test fixture.
        const auto fixture = workspace.parent_path();
        if (fixture != outside.parent_path() || outside.filename() != L"outside"
            || !fixture.filename().wstring().starts_with(L"hh_codex_token_fixture_")
            || !std::filesystem::is_directory(outside)
            || std::filesystem::is_symlink(outside)
            || std::filesystem::directory_iterator(outside)
                != std::filesystem::directory_iterator{})
            invalid("Only empty, isolated outside test fixtures may receive ACLs");
        auto error = GetNamedSecurityInfoW(path.wstring().data(), SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION, nullptr, nullptr, &old_dacl, nullptr,
            reinterpret_cast<PSECURITY_DESCRIPTOR*>(&descriptor.ptr));
        if (error) throw failure("GetNamedSecurityInfoW(fixture deny)", error);

        PSID raw_sid = nullptr;
        if (!ConvertStringSidToSidW(capability_sid.c_str(), &raw_sid))
            fail("ConvertStringSidToSidW");
        fixture_local_alloc sid(raw_sid);
        EXPLICIT_ACCESSW entry{};
        entry.grfAccessPermissions = FILE_GENERIC_WRITE | DELETE |
            FILE_DELETE_CHILD | WRITE_DAC | WRITE_OWNER;
        entry.grfAccessMode = DENY_ACCESS;
        entry.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
        entry.Trustee.TrusteeForm = TRUSTEE_IS_SID;
        entry.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
        entry.Trustee.ptstrName = static_cast<LPWSTR>(sid.ptr);
        PACL new_acl = nullptr;
        error = SetEntriesInAclW(1, &entry, old_dacl, &new_acl);
        if (error) throw failure("SetEntriesInAclW(fixture deny)", error);
        fixture_local_alloc scoped_acl{new_acl};
        error = SetNamedSecurityInfoW(path.wstring().data(), SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION, nullptr, nullptr, new_acl, nullptr);
        if (error) throw failure("SetNamedSecurityInfoW(fixture deny)", error);
        changed = true;
    }

    ~fixture_deny_write_state()
    {
        if (changed)
            record_cleanup("SetNamedSecurityInfoW(restore fixture)", SetNamedSecurityInfoW(path.wstring().data(), SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION, nullptr, nullptr, old_dacl, nullptr));
    }

};

fixture_deny_write::fixture_deny_write(const std::filesystem::path& workspace, const std::filesystem::path& outside, const std::wstring& capability)
    : state_(std::make_unique<fixture_deny_write_state>(workspace, outside, capability)) {}
fixture_deny_write::~fixture_deny_write() = default;
}
