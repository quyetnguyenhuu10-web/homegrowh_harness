// Verify SetFileSecurityW changes only a disposable root's DACL:
// existing descendants are untouched; newly-created files inherit the ACE.
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include <Aclapi.h>
#include <Sddl.h>

#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>

namespace {
namespace fs = std::filesystem;
struct local {
    void* value = nullptr;
    explicit local(void* v = nullptr) : value(v) {}
    ~local() { if (value) LocalFree(value); }
    local(const local&) = delete;
    local& operator=(const local&) = delete;
};
void require(bool yes, const char* why) {
    if (!yes) throw std::runtime_error(why);
}
void set_local_dacl(const fs::path& path, PACL dacl) {
    SECURITY_DESCRIPTOR sd{};
    require(InitializeSecurityDescriptor(&sd, SECURITY_DESCRIPTOR_REVISION),
        "InitializeSecurityDescriptor");
    require(SetSecurityDescriptorDacl(&sd, TRUE, dacl, FALSE),
        "SetSecurityDescriptorDacl");
    require(SetFileSecurityW(path.c_str(), DACL_SECURITY_INFORMATION, &sd),
        "SetFileSecurityW");
}
bool has_sid_allow(const fs::path& path, PSID sid) {
    PACL dacl = nullptr;
    PSECURITY_DESCRIPTOR sd = nullptr;
    const DWORD status = GetNamedSecurityInfoW(
        const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
        nullptr, nullptr, &dacl, nullptr, &sd);
    if (status) throw std::runtime_error("GetNamedSecurityInfoW target");
    local guard{sd};
    if (!dacl) return false;
    for (DWORD n = 0; n < dacl->AceCount; ++n) {
        void* pointer = nullptr;
        if (!GetAce(dacl, n, &pointer)) continue;
        auto* header = static_cast<ACE_HEADER*>(pointer);
        if (header->AceType != ACCESS_ALLOWED_ACE_TYPE) continue;
        auto* allowed = static_cast<ACCESS_ALLOWED_ACE*>(pointer);
        if (EqualSid(const_cast<DWORD*>(&allowed->SidStart), sid)) return true;
    }
    return false;
}
}
int wmain() {
    try {
        const fs::path parent = fs::weakly_canonical(fs::temp_directory_path());
        const fs::path root = parent / (L"hh_root_only_acl_" +
            std::to_wstring(GetCurrentProcessId()) + L"_" +
            std::to_wstring(GetTickCount64()));
        require(fs::create_directory(root), "Disposable fixture exists");
        struct cleanup {
            fs::path path, parent;
            ~cleanup() {
                if (path.parent_path() != parent ||
                    !path.filename().wstring().starts_with(L"hh_root_only_acl_")) return;
                std::error_code ignored;
                fs::remove_all(path, ignored);
            }
        } fixture{root, parent};
        const auto old_file = root / L"existing.txt";
        { std::ofstream file(old_file); file << "UNCHANGED"; }
        PACL original_acl = nullptr;
        PSECURITY_DESCRIPTOR original_descriptor = nullptr;
        require(GetNamedSecurityInfoW(const_cast<LPWSTR>(root.c_str()),
            SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr,
            &original_acl, nullptr, &original_descriptor) == ERROR_SUCCESS,
            "GetNamedSecurityInfoW(root)");
        local original{original_descriptor};
        struct rollback {
            fs::path root;
            PACL acl;
            ~rollback() { try { set_local_dacl(root, acl); } catch (...) {} }
        } restore{root, original_acl};
        local sid;
        PSID raw_sid = nullptr;
        require(ConvertStringSidToSidW(L"S-1-5-21-40291401-40291402-40291403-40291404",
            &raw_sid), "ConvertStringSidToSidW");
        sid.value = raw_sid;
        require(!has_sid_allow(old_file, raw_sid), "Unexpected fixture SID");
        EXPLICIT_ACCESSW grant{};
        grant.grfAccessPermissions = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
        grant.grfAccessMode = GRANT_ACCESS;
        grant.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
        grant.Trustee.TrusteeForm = TRUSTEE_IS_SID;
        grant.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
        grant.Trustee.ptstrName = static_cast<LPWSTR>(raw_sid);
        PACL next = nullptr;
        require(SetEntriesInAclW(1, &grant, original_acl, &next) == ERROR_SUCCESS,
            "SetEntriesInAclW");
        local next_guard{next};
        set_local_dacl(root, next);
        const bool root_has_ace = has_sid_allow(root, raw_sid);
        const bool old_unchanged = !has_sid_allow(old_file, raw_sid);
        const auto new_file = root / L"new.txt";
        { std::ofstream file(new_file); file << "NEW"; }
        const bool new_inherited = has_sid_allow(new_file, raw_sid);
        std::cout << "ROOT_ACE=" << root_has_ace << '\n'
                  << "EXISTING_FILE_UNCHANGED=" << old_unchanged << '\n'
                  << "NEW_FILE_INHERITED=" << new_inherited << '\n';
        return root_has_ace && old_unchanged && new_inherited ? 0 : 1;
    } catch (const std::exception& error) {
        std::cerr << "ROOT_ONLY_TEST_ERROR=" << error.what() << '\n';
        return 1;
    }
}
