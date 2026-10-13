// Tests ONLY disposable fake C:/D: trees. There is no whole-drive ACL edit
// and NO recursive loop to grant access outside the declared workspace.
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include <Aclapi.h>
#include <Sddl.h>
#include <bcrypt.h>

#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>

namespace
{
    namespace fs = std::filesystem;

    struct failure : std::runtime_error
    {
        failure(const char* what, DWORD error)
            : std::runtime_error(std::string(what) + " Win32=" + std::to_string(error)) {}
    };
    void require(bool good, const char* why)
    {
        if (!good) throw std::runtime_error(why);
    }
    struct handle
    {
        HANDLE h = nullptr;
        explicit handle(HANDLE value = nullptr) : h(value) {}
        ~handle() { if (h && h != INVALID_HANDLE_VALUE) CloseHandle(h); }
        handle(const handle&) = delete;
        handle& operator=(const handle&) = delete;
    };
    struct local
    {
        void* p = nullptr;
        explicit local(void* value = nullptr) : p(value) {}
        ~local() { if (p) LocalFree(p); }
        local(const local&) = delete;
        local& operator=(const local&) = delete;
    };
    struct fixture
    {
        fs::path root;
        fs::path expected_parent;
        bool created = false;
        ~fixture()
        {
            if (!created || root.parent_path() != expected_parent ||
                !root.filename().wstring().starts_with(L"hh_root_acl_test_"))
                return;
            std::error_code ec;
            fs::remove_all(root, ec);
            std::cout << "FIXTURE_CLEANED=" << (!fs::exists(root)) << '\n';
        }
    };
    struct revert_impersonation
    {
        bool active = false;
        ~revert_impersonation() { if (active) RevertToSelf(); }
    };

    std::wstring make_random_sid_text()
    {
        unsigned int random[4]{};
        require(BCRYPT_SUCCESS(BCryptGenRandom(nullptr,
            reinterpret_cast<PUCHAR>(random), sizeof(random),
            BCRYPT_USE_SYSTEM_PREFERRED_RNG)), "BCryptGenRandom(SID) failed");
        return L"S-1-5-21-" + std::to_wstring(random[0]) + L"-" +
            std::to_wstring(random[1]) + L"-" + std::to_wstring(random[2]) +
            L"-" + std::to_wstring(random[3]);
    }

    // Exactly one SetNamedSecurityInfoW call on this root, using OI|CI.
    // This does not walk descendants from this test program.
    void grant_root_ace(const fs::path& root, PSID capability,
        ACCESS_MASK rights)
    {
        PSECURITY_DESCRIPTOR old_sd = nullptr;
        PACL old_dacl = nullptr;
        const DWORD get = GetNamedSecurityInfoW(
            const_cast<LPWSTR>(root.c_str()), SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION, nullptr, nullptr,
            &old_dacl, nullptr, &old_sd);
        if (get) throw failure("GetNamedSecurityInfoW(root)", get);
        local old_owner{old_sd};

        EXPLICIT_ACCESSW entry{};
        entry.grfAccessPermissions = rights;
        entry.grfAccessMode = GRANT_ACCESS;
        entry.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
        entry.Trustee.TrusteeForm = TRUSTEE_IS_SID;
        entry.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
        entry.Trustee.ptstrName = static_cast<LPWSTR>(capability);
        PACL dacl = nullptr;
        const DWORD build = SetEntriesInAclW(1, &entry, old_dacl, &dacl);
        if (build) throw failure("SetEntriesInAclW(root)", build);
        local acl_owner{dacl};

        const DWORD set = SetNamedSecurityInfoW(
            const_cast<LPWSTR>(root.c_str()), SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION, nullptr, nullptr,
            dacl, nullptr);
        if (set) throw failure("SetNamedSecurityInfoW(root)", set);
    }
    void seed(const fs::path& path, const char* text)
    {
        std::ofstream output(path, std::ios::binary);
        require(static_cast<bool>(output), "Could not seed test fixture");
        output << text;
    }
    bool can_open(const fs::path& path, DWORD access)
    {
        handle file(CreateFileW(path.c_str(), access,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr));
        return file.h != INVALID_HANDLE_VALUE;
    }
    bool can_create(const fs::path& path)
    {
        handle file(CreateFileW(path.c_str(), GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr));
        return file.h != INVALID_HANDLE_VALUE;
    }
    bool can_delete(const fs::path& path)
    {
        return DeleteFileW(path.c_str()) != FALSE;
    }
    bool can_rename(const fs::path& from, const fs::path& to)
    {
        return MoveFileW(from.c_str(), to.c_str()) != FALSE;
    }
    bool can_mkdir(const fs::path& path)
    {
        return CreateDirectoryW(path.c_str(), nullptr) != FALSE;
    }
    bool has_inherited_ace(const fs::path& path, PSID sid, ACCESS_MASK rights)
    {
        PSECURITY_DESCRIPTOR sd = nullptr;
        PACL dacl = nullptr;
        const DWORD get = GetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()),
            SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
            nullptr, nullptr, &dacl, nullptr, &sd);
        if (get) throw failure("GetNamedSecurityInfoW(verify inherited)", get);
        local owner{sd};
        if (!dacl) return false;
        for (DWORD i = 0; i < dacl->AceCount; ++i)
        {
            void* raw = nullptr;
            if (!GetAce(dacl, i, &raw)) continue;
            const auto* head = static_cast<ACE_HEADER*>(raw);
            if (head->AceType != ACCESS_ALLOWED_ACE_TYPE ||
                (head->AceFlags & INHERITED_ACE) == 0) continue;
            const auto* allow = static_cast<ACCESS_ALLOWED_ACE*>(raw);
            if (EqualSid(const_cast<DWORD*>(&allow->SidStart), sid) &&
                (allow->Mask & rights) == rights) return true;
        }
        return false;
    }
}

int wmain()
{
    try
    {
        wchar_t self[MAX_PATH]{};
        const DWORD chars = GetModuleFileNameW(nullptr, self, MAX_PATH);
        require(chars > 0 && chars < MAX_PATH, "GetModuleFileNameW failed");
        const auto parent = fs::canonical(fs::path(self).parent_path());
        fixture data{parent / (L"hh_root_acl_test_" +
            std::to_wstring(GetCurrentProcessId()) + L"_" +
            std::to_wstring(GetTickCount64())), parent};
        data.created = fs::create_directory(data.root);
        require(data.created, "New fixture was not created");

        const auto fake_c = data.root / L"fake_C";
        const auto fake_d = data.root / L"fake_D";
        const auto c_bin = fake_c / L"tools";
        const auto d_bin = fake_d / L"tools";
        const auto workspace = fake_d / L"workspace";
        const auto nested = workspace / L"existing";
        fs::create_directories(c_bin);
        fs::create_directories(d_bin);
        fs::create_directories(nested);
        const auto exe = d_bin / L"whoami.exe";
        wchar_t system_dir[MAX_PATH]{};
        require(GetSystemDirectoryW(system_dir, MAX_PATH) > 0,
            "GetSystemDirectoryW failed");
        fs::copy_file(fs::path(system_dir) / L"whoami.exe", exe);
        const auto c_read = c_bin / L"c_read.txt";
        const auto d_read = d_bin / L"d_read.txt";
        const auto c_delete = c_bin / L"c_delete.txt";
        const auto d_delete = d_bin / L"d_delete.txt";
        const auto d_rename = d_bin / L"d_rename.txt";
        const auto d_overwrite = d_bin / L"d_overwrite.txt";
        const auto inside_delete = nested / L"inside_delete.txt";
        const auto inside_write = nested / L"inside_write.txt";
        const auto inside_rename = nested / L"inside_rename.txt";
        for (const auto& file : {c_read, d_read, c_delete, d_delete,
            d_rename, d_overwrite, inside_delete, inside_write, inside_rename})
            seed(file, "ORIGINAL");

        const auto sid_text = make_random_sid_text();
        PSID raw_sid = nullptr;
        require(ConvertStringSidToSidW(sid_text.c_str(), &raw_sid) != FALSE,
            "ConvertStringSidToSidW failed");
        local capability{raw_sid};

        // The ONLY ACL changes are these THREE parent-directory calls.
        // The .exe and all sentinel files were created BEFORE these calls.
        grant_root_ace(fake_c, raw_sid, FILE_GENERIC_READ | FILE_GENERIC_EXECUTE);
        grant_root_ace(fake_d, raw_sid, FILE_GENERIC_READ | FILE_GENERIC_EXECUTE);
        grant_root_ace(workspace, raw_sid, FILE_ALL_ACCESS);
        std::cout << "ACL_GRANT_ROOT_CALLS=3 (fake_C RX, fake_D RX, workspace FULL)\n";
        std::cout << "ACL_GRANT_ON_INDIVIDUAL_FILES=0\n";

        const bool inherited_exe = has_inherited_ace(exe, raw_sid, FILE_EXECUTE);
        const bool inherited_nested = has_inherited_ace(inside_write, raw_sid, FILE_WRITE_DATA | DELETE);
        std::cout << "PREEXISTING_EXE_INHERITED_RX=" << inherited_exe << '\n';
        std::cout << "PREEXISTING_WORKSPACE_FILE_INHERITED_WRITE_DELETE=" << inherited_nested << '\n';

        handle original;
        require(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE,
            &original.h) != FALSE, "OpenProcessToken failed");
        SID_AND_ATTRIBUTES capability_entry{};
        capability_entry.Sid = raw_sid;
        handle restricted;
        // NO WRITE_RESTRICTED: the second access check applies also to DELETE.
        require(CreateRestrictedToken(original.h, DISABLE_MAX_PRIVILEGE,
            0, nullptr, 0, nullptr, 1, &capability_entry, &restricted.h) != FALSE,
            "CreateRestrictedToken(full) failed");
        require(IsTokenRestricted(restricted.h) != FALSE, "Token is not restricted");
        handle impersonation;
        require(DuplicateTokenEx(restricted.h, TOKEN_IMPERSONATE | TOKEN_QUERY,
            nullptr, SecurityImpersonation, TokenImpersonation, &impersonation.h) != FALSE,
            "DuplicateTokenEx(impersonation) failed");

        bool c_read_ok, d_read_ok, execute_ok, c_delete_denied, d_delete_denied,
            d_write_denied, d_rename_denied, d_create_denied, d_mkdir_denied,
            inside_write_ok, inside_delete_ok, inside_rename_ok, inside_create_ok,
            inside_mkdir_ok;
        {
            revert_impersonation revert;
            require(ImpersonateLoggedOnUser(impersonation.h) != FALSE,
                "ImpersonateLoggedOnUser(full restricted token) failed");
            revert.active = true;
            c_read_ok = can_open(c_read, FILE_READ_DATA);
            d_read_ok = can_open(d_read, FILE_READ_DATA);
            execute_ok = can_open(exe, FILE_EXECUTE);
            c_delete_denied = !can_delete(c_delete);
            d_delete_denied = !can_delete(d_delete);
            d_write_denied = !can_open(d_overwrite, FILE_WRITE_DATA);
            d_rename_denied = !can_rename(d_rename, d_bin / L"changed.txt");
            d_create_denied = !can_create(d_bin / L"outside_created.txt");
            d_mkdir_denied = !can_mkdir(d_bin / L"outside_newdir");
            inside_write_ok = can_open(inside_write, FILE_WRITE_DATA);
            inside_delete_ok = can_delete(inside_delete);
            inside_rename_ok = can_rename(inside_rename, nested / L"renamed.txt");
            inside_create_ok = can_create(nested / L"created.txt");
            inside_mkdir_ok = can_mkdir(nested / L"newdir");
        }

        std::cout << "FULL_RESTRICTED_TOKEN=1\n";
        std::cout << "C_READ=" << c_read_ok << '\n';
        std::cout << "D_READ=" << d_read_ok << '\n';
        std::cout << "D_EXECUTE_OPEN=" << execute_ok << '\n';
        std::cout << "C_DELETE_DENIED=" << c_delete_denied << '\n';
        std::cout << "D_DELETE_DENIED=" << d_delete_denied << '\n';
        std::cout << "D_WRITE_DENIED=" << d_write_denied << '\n';
        std::cout << "D_RENAME_DENIED=" << d_rename_denied << '\n';
        std::cout << "D_CREATE_DENIED=" << d_create_denied << '\n';
        std::cout << "D_MKDIR_DENIED=" << d_mkdir_denied << '\n';
        std::cout << "WORKSPACE_WRITE=" << inside_write_ok << '\n';
        std::cout << "WORKSPACE_DELETE=" << inside_delete_ok << '\n';
        std::cout << "WORKSPACE_RENAME=" << inside_rename_ok << '\n';
        std::cout << "WORKSPACE_CREATE=" << inside_create_ok << '\n';
        std::cout << "WORKSPACE_MKDIR=" << inside_mkdir_ok << '\n';
        const bool outside_unchanged =
            fs::exists(c_delete) && fs::exists(d_delete) &&
            fs::exists(d_rename) && !fs::exists(d_bin / L"changed.txt") &&
            !fs::exists(d_bin / L"outside_created.txt") &&
            !fs::exists(d_bin / L"outside_newdir");
        std::cout << "OUTSIDE_UNCHANGED=" << outside_unchanged << '\n';
        const bool passed = inherited_exe && inherited_nested &&
            c_read_ok && d_read_ok && execute_ok &&
            c_delete_denied && d_delete_denied && d_write_denied &&
            d_rename_denied && d_create_denied && d_mkdir_denied &&
            inside_write_ok && inside_delete_ok && inside_rename_ok &&
            inside_create_ok && inside_mkdir_ok && outside_unchanged;
        std::cout << "ROOT_INHERITANCE_FULL_TOKEN=" << (passed ? "PASS" : "FAIL") << '\n';
        std::cout << "CHILD_PROCESS_UNDER_FULL_TOKEN=NOT_TESTED\n";
        return passed ? 0 : 1;
    }
    catch (const std::exception& error)
    {
        std::cerr << "ROOT_INHERITANCE_EXPERIMENT_ERROR=" << error.what() << '\n';
        return 1;
    }
}
