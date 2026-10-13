#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include <Aclapi.h>
#include <Authz.h>

#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>

namespace
{
    struct win32_error : std::runtime_error
    {
        explicit win32_error(const char* action, DWORD code)
            : std::runtime_error(std::string(action) + " Win32=" + std::to_string(code)) {}
    };
    void require(bool valid, const char* what)
    {
        if (!valid) throw std::runtime_error(what);
    }
    struct local_memory
    {
        void* p = nullptr;
        ~local_memory() { if (p) LocalFree(p); }
    };
    struct authz_manager
    {
        AUTHZ_RESOURCE_MANAGER_HANDLE h = nullptr;
        ~authz_manager() { if (h) AuthzFreeResourceManager(h); }
    };
    struct authz_context
    {
        AUTHZ_CLIENT_CONTEXT_HANDLE h = nullptr;
        ~authz_context() { if (h) AuthzFreeContext(h); }
    };
    struct file_fixture
    {
        std::filesystem::path root;
        ~file_fixture()
        {
            // Only remove this invocation's newly created fixture.
            if (root.filename().wstring().starts_with(L"hh_account_acl_fixture_")
                && root.parent_path() == std::filesystem::temp_directory_path())
            {
                std::error_code ignored;
                std::filesystem::remove_all(root, ignored);
            }
        }
    };
    std::vector<BYTE> account_sid(const wchar_t* account)
    {
        DWORD bytes = 0, chars = 0;
        SID_NAME_USE use{};
        LookupAccountNameW(nullptr, account, nullptr, &bytes, nullptr, &chars, &use);
        if (!bytes) throw win32_error("LookupAccountNameW(size)", GetLastError());
        std::vector<BYTE> result(bytes);
        std::wstring domain(chars, L'\0');
        if (!LookupAccountNameW(nullptr, account, result.data(), &bytes,
                domain.data(), &chars, &use))
            throw win32_error("LookupAccountNameW", GetLastError());
        require(use == SidTypeUser, "Account target must be a real user SID");
        return result;
    }
    void apply_acl(const std::filesystem::path& path, PSID target_sid, bool deny)
    {
        PSECURITY_DESCRIPTOR raw = nullptr;
        PACL existing = nullptr;
        DWORD status = GetNamedSecurityInfoW(
            const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION, nullptr, nullptr, &existing,
            nullptr, &raw);
        if (status) throw win32_error("GetNamedSecurityInfoW", status);
        local_memory old_sd{raw};

        EXPLICIT_ACCESSW ace{};
        ace.grfAccessPermissions = FILE_ALL_ACCESS;
        ace.grfAccessMode = deny ? DENY_ACCESS : GRANT_ACCESS;
        ace.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
        ace.Trustee.TrusteeForm = TRUSTEE_IS_SID;
        ace.Trustee.TrusteeType = TRUSTEE_IS_USER;
        ace.Trustee.ptstrName = static_cast<LPWSTR>(target_sid);
        PACL updated = nullptr;
        status = SetEntriesInAclW(1, &ace, existing, &updated);
        if (status) throw win32_error("SetEntriesInAclW", status);
        local_memory new_acl{updated};
        status = SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()),
            SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
            nullptr, nullptr, updated, nullptr);
        if (status) throw win32_error("SetNamedSecurityInfoW", status);
    }
    void apply_runtime_read_execute_acl(const std::filesystem::path& path, PSID sandbox_sid)
    {
        // This deliberately changes ACLs only on a new fixture directory.
        // Give the sandbox account access to execute host-installed runtimes,
        // but explicitly deny its write/rename/delete/security rights.
        PSECURITY_DESCRIPTOR raw = nullptr;
        PACL existing = nullptr;
        DWORD status = GetNamedSecurityInfoW(
            const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION, nullptr, nullptr, &existing, nullptr, &raw);
        if (status) throw win32_error("GetNamedSecurityInfoW(runtime)", status);
        local_memory original{raw};

        EXPLICIT_ACCESSW entries[2]{};
        const ACCESS_MASK forbidden = FILE_WRITE_DATA | FILE_APPEND_DATA |
            FILE_WRITE_EA | FILE_WRITE_ATTRIBUTES | FILE_DELETE_CHILD |
            DELETE | WRITE_DAC | WRITE_OWNER;
        const ACCESS_MASK permitted = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
        for (auto& entry : entries)
        {
            entry.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
            entry.Trustee.TrusteeForm = TRUSTEE_IS_SID;
            entry.Trustee.TrusteeType = TRUSTEE_IS_USER;
            entry.Trustee.ptstrName = static_cast<LPWSTR>(sandbox_sid);
        }
        entries[0].grfAccessMode = DENY_ACCESS;
        entries[0].grfAccessPermissions = forbidden;
        entries[1].grfAccessMode = GRANT_ACCESS;
        entries[1].grfAccessPermissions = permitted;
        PACL updated = nullptr;
        status = SetEntriesInAclW(2, entries, existing, &updated);
        if (status) throw win32_error("SetEntriesInAclW(runtime)", status);
        local_memory new_acl{updated};
        status = SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()),
            SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
            nullptr, nullptr, updated, nullptr);
        if (status) throw win32_error("SetNamedSecurityInfoW(runtime)", status);
    }
    bool has_access(AUTHZ_CLIENT_CONTEXT_HANDLE identity,
        const std::filesystem::path& path, ACCESS_MASK requested)
    {
        PSECURITY_DESCRIPTOR raw = nullptr;
        DWORD status = GetNamedSecurityInfoW(
            const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION |
                DACL_SECURITY_INFORMATION, nullptr, nullptr, nullptr,
            nullptr, &raw);
        if (status) throw win32_error("GetNamedSecurityInfoW(check)", status);
        local_memory sd{raw};
        AUTHZ_ACCESS_REQUEST request{};
        request.DesiredAccess = requested;
        DWORD granted = 0, error = 0;
        AUTHZ_ACCESS_REPLY reply{};
        reply.ResultListLength = 1;
        reply.GrantedAccessMask = &granted;
        reply.Error = &error;
        if (!AuthzAccessCheck(0, identity, &request, nullptr,
            raw, nullptr, 0, &reply, nullptr))
            throw win32_error("AuthzAccessCheck", GetLastError());
        if (error == ERROR_ACCESS_DENIED) return false;
        if (error != ERROR_SUCCESS) throw win32_error("AuthzAccessCheck(reply)", error);
        return (granted & requested) == requested;
    }
    void assert_permission(AUTHZ_CLIENT_CONTEXT_HANDLE identity,
        const std::filesystem::path& path, ACCESS_MASK mask,
        bool expected, const char* description)
    {
        const bool actual = has_access(identity, path, mask);
        std::cout << description << "=" << (actual ? "ALLOW" : "DENY") << '\n';
        if (actual != expected)
            throw std::runtime_error(std::string("Unexpected Authz result: ") + description);
    }
}

int wmain()
{
    try
    {
        // This test does not require the other account's password. It uses
        // that account's real SID with Authz, not a logged-in process token.
        wchar_t computer[MAX_COMPUTERNAME_LENGTH + 1]{};
        DWORD computer_size = MAX_COMPUTERNAME_LENGTH + 1;
        if (!GetComputerNameW(computer, &computer_size))
            throw win32_error("GetComputerNameW", GetLastError());
        const std::wstring account_name = std::wstring(computer) + L"\\CodexSandboxOffline";
        const auto sandbox_sid = account_sid(account_name.c_str());
        const auto basename = L"hh_account_acl_fixture_" +
            std::to_wstring(GetCurrentProcessId()) + L"_" +
            std::to_wstring(GetTickCount64());
        file_fixture fixture{std::filesystem::temp_directory_path() / basename};
        require(std::filesystem::create_directory(fixture.root), "Fixture already exists");
        const auto repo_a = fixture.root / L"repoA";
        const auto repo_b = fixture.root / L"repoB";
        const auto runtime_dir = fixture.root / L"host_runtime_read_execute_only";
        require(std::filesystem::create_directory(repo_a), "Create repoA failed");
        require(std::filesystem::create_directory(repo_b), "Create repoB failed");
        require(std::filesystem::create_directory(runtime_dir), "Create runtime fixture failed");
        apply_acl(repo_a, const_cast<BYTE*>(sandbox_sid.data()), false);
        apply_acl(repo_b, const_cast<BYTE*>(sandbox_sid.data()), true);
        apply_runtime_read_execute_acl(runtime_dir, const_cast<BYTE*>(sandbox_sid.data()));
        const auto inside = repo_a / L"allowed.txt";
        const auto secret = repo_b / L"secret.txt";
        const auto tool = runtime_dir / L"runtime_tool.exe";
        { std::ofstream f(inside); f << "REPO_A"; }
        { std::ofstream f(secret); f << "REPO_B_SENTINEL"; }
        { std::ofstream f(tool); f << "RUNTIME_FIXTURE_NOT_AN_ACTUAL_EXE"; }
        require(std::filesystem::exists(inside) && std::filesystem::exists(secret)
            && std::filesystem::exists(tool),
            "Host cannot create sentinel files");

        authz_manager manager;
        if (!AuthzInitializeResourceManager(AUTHZ_RM_FLAG_NO_AUDIT,
            nullptr, nullptr, nullptr, L"HH Account ACL fixture", &manager.h))
            throw win32_error("AuthzInitializeResourceManager", GetLastError());

        authz_context sandbox;
        const LUID identifier{};
        if (!AuthzInitializeContextFromSid(AUTHZ_SKIP_TOKEN_GROUPS,
                const_cast<BYTE*>(sandbox_sid.data()), manager.h,
                nullptr, identifier, nullptr, &sandbox.h))
            throw win32_error("AuthzInitializeContextFromSid", GetLastError());

        HANDLE raw = nullptr;
        if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw))
            throw win32_error("OpenProcessToken", GetLastError());
        authz_context host;
        if (!AuthzInitializeContextFromToken(0, raw, manager.h, nullptr,
                identifier, nullptr, &host.h))
        {
            const DWORD error = GetLastError();
            CloseHandle(raw);
            throw win32_error("AuthzInitializeContextFromToken", error);
        }
        CloseHandle(raw);

        assert_permission(sandbox.h, repo_a, FILE_LIST_DIRECTORY, true, "A_LIST_REPO_A");
        assert_permission(sandbox.h, repo_a, FILE_ADD_FILE, true, "A_CREATE_REPO_A");
        assert_permission(sandbox.h, inside, FILE_READ_DATA, true, "A_READ_CHILD_A");
        assert_permission(sandbox.h, inside, FILE_WRITE_DATA, true, "A_WRITE_CHILD_A");
        assert_permission(sandbox.h, inside, DELETE, true, "A_DELETE_CHILD_A");

        assert_permission(sandbox.h, repo_b, FILE_LIST_DIRECTORY, false, "A_LIST_REPO_B");
        assert_permission(sandbox.h, repo_b, FILE_ADD_FILE, false, "A_CREATE_REPO_B");
        assert_permission(sandbox.h, repo_b, FILE_DELETE_CHILD, false, "A_DELETE_CHILD_FROM_B");
        assert_permission(sandbox.h, secret, FILE_READ_DATA, false, "A_READ_CHILD_B");
        assert_permission(sandbox.h, secret, FILE_WRITE_DATA, false, "A_WRITE_CHILD_B");
        assert_permission(sandbox.h, secret, DELETE, false, "A_DELETE_CHILD_B");
        assert_permission(sandbox.h, secret, WRITE_DAC, false, "A_CHANGE_ACL_CHILD_B");

        assert_permission(host.h, secret, FILE_READ_DATA, true, "HOST_READ_REPO_B");
        assert_permission(host.h, secret, FILE_WRITE_DATA, true, "HOST_WRITE_REPO_B");
        // Runtime tree is intentionally R/X; the same SID must fail every
        // mutation class, including delete via the PARENT directory.
        assert_permission(sandbox.h, runtime_dir, FILE_LIST_DIRECTORY, true, "RUNTIME_LIST_ALLOW");
        assert_permission(sandbox.h, tool, FILE_READ_DATA, true, "RUNTIME_READ_ALLOW");
        assert_permission(sandbox.h, tool, FILE_EXECUTE, true, "RUNTIME_EXECUTE_ALLOW");
        assert_permission(sandbox.h, runtime_dir, FILE_ADD_FILE, false, "RUNTIME_CREATE_DENY");
        assert_permission(sandbox.h, runtime_dir, FILE_ADD_SUBDIRECTORY, false, "RUNTIME_MKDIR_DENY");
        assert_permission(sandbox.h, runtime_dir, FILE_DELETE_CHILD, false, "RUNTIME_DELETE_CHILD_DENY");
        assert_permission(sandbox.h, tool, FILE_WRITE_DATA, false, "RUNTIME_WRITE_DENY");
        assert_permission(sandbox.h, tool, FILE_APPEND_DATA, false, "RUNTIME_APPEND_DENY");
        assert_permission(sandbox.h, tool, DELETE, false, "RUNTIME_DELETE_DENY");
        assert_permission(sandbox.h, tool, WRITE_DAC, false, "RUNTIME_CHANGE_ACL_DENY");
        assert_permission(host.h, tool, FILE_READ_DATA, true, "HOST_RUNTIME_READ_ALLOW");
        assert_permission(host.h, tool, FILE_WRITE_DATA, true, "HOST_RUNTIME_WRITE_ALLOW");
        std::ifstream verify(secret);
        std::string marker;
        std::getline(verify, marker);
        require(marker == "REPO_B_SENTINEL", "Repo B sentinel changed");
        std::cout << "AUTHZ_SID_ONLY_FIXTURE=PASS\n";
        std::cout << "SEPARATE_ACCOUNT_PROCESS=NOT_TESTED_NO_TOKEN\n";
        std::cout << "PARENT_NAME_VISIBILITY=NOT_RESTRICTED\n";
        return 0;
    }
    catch (const std::exception& e)
    {
        std::cerr << "AUTHZ_FIXTURE_FAILED: " << e.what() << '\n';
        return 1;
    }
}
