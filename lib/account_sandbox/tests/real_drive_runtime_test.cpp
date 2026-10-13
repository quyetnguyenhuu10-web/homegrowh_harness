// Compatibility experiment on ACTUAL C:/D: runtimes with FULL restricting
// SID checks. Does not modify C:/D: root ACLs: they already grant inherited
// RX to BUILTIN\Users. ONLY a disposable workspace is given an extra full
// access capability SID. This deliberately does not prove arbitrary external
// paths cannot be writable by the Users group.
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
        explicit failure(const char* operation, DWORD code)
            : std::runtime_error(std::string(operation) + " win32=" + std::to_string(code)) {}
    };
    void check(bool valid, const char* why)
    {
        if (!valid) throw std::runtime_error(why);
    }
    struct owned_handle
    {
        HANDLE value = nullptr;
        explicit owned_handle(HANDLE v = nullptr) : value(v) {}
        ~owned_handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
        owned_handle(const owned_handle&) = delete;
        owned_handle& operator=(const owned_handle&) = delete;
    };
    struct local
    {
        void* ptr = nullptr;
        explicit local(void* v = nullptr) : ptr(v) {}
        ~local() { if (ptr) LocalFree(ptr); }
        local(const local&) = delete;
        local& operator=(const local&) = delete;
    };
    std::wstring random_capability_sid()
    {
        unsigned int random[4]{};
        check(BCRYPT_SUCCESS(BCryptGenRandom(nullptr, reinterpret_cast<PUCHAR>(random),
            sizeof(random), BCRYPT_USE_SYSTEM_PREFERRED_RNG)), "BCryptGenRandom failed");
        return L"S-1-5-21-" + std::to_wstring(random[0]) + L"-" +
            std::to_wstring(random[1]) + L"-" + std::to_wstring(random[2]) +
            L"-" + std::to_wstring(random[3]);
    }
    void grant_workspace_only(const fs::path& directory, PSID sid)
    {
        PSECURITY_DESCRIPTOR sd = nullptr;
        PACL existing = nullptr;
        DWORD code = GetNamedSecurityInfoW(const_cast<LPWSTR>(directory.c_str()),
            SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr,
            &existing, nullptr, &sd);
        if (code) throw failure("GetNamedSecurityInfoW(workspace)", code);
        local guard{sd};
        EXPLICIT_ACCESSW entry{};
        entry.grfAccessPermissions = FILE_ALL_ACCESS;
        entry.grfAccessMode = GRANT_ACCESS;
        entry.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
        entry.Trustee.TrusteeForm = TRUSTEE_IS_SID;
        entry.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
        entry.Trustee.ptstrName = static_cast<LPWSTR>(sid);
        PACL next = nullptr;
        code = SetEntriesInAclW(1, &entry, existing, &next);
        if (code) throw failure("SetEntriesInAclW(workspace)", code);
        local next_guard{next};
        code = SetNamedSecurityInfoW(const_cast<LPWSTR>(directory.c_str()),
            SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr, next, nullptr);
        if (code) throw failure("SetNamedSecurityInfoW(workspace)", code);
    }
    struct disposable
    {
        fs::path parent;
        fs::path root;
        bool created = false;
        ~disposable()
        {
            if (created && root.parent_path() == parent &&
                root.filename().wstring().starts_with(L"hh_actual_runtime_"))
            {
                std::error_code error;
                fs::remove_all(root, error);
                std::cout << "FIXTURE_CLEANED=" << !fs::exists(root) << '\n';
                if (error) std::cout << "FIXTURE_CLEANUP_ERROR=" << error.value() << '\n';
            }
        }
    };
    std::wstring quote(const std::wstring& raw)
    {
        // All invoked argv are fixed here; paths cannot contain quotes.
        check(raw.find(L'"') == std::wstring::npos, "Quoted path rejected");
        return L"\"" + raw + L"\"";
    }
    DWORD launch(HANDLE restricted, const fs::path& executable,
        const std::vector<std::wstring>& args, const fs::path& workspace,
        const fs::path& output_path)
    {
        SECURITY_ATTRIBUTES inheritable{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
        owned_handle input(CreateFileW(L"NUL", GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE, &inheritable, OPEN_EXISTING, 0, nullptr));
        if (input.value == INVALID_HANDLE_VALUE)
            throw failure("CreateFileW(NUL)", GetLastError());
        owned_handle output(CreateFileW(output_path.c_str(), GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE, &inheritable, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr));
        if (output.value == INVALID_HANDLE_VALUE)
            throw failure("CreateFileW(runtime output)", GetLastError());

        std::wstring command = quote(executable.wstring());
        for (const auto& arg : args) command += L" " + quote(arg);
        std::vector<wchar_t> command_buffer(command.begin(), command.end());
        command_buffer.push_back(L'\0');
        STARTUPINFOW startup{};
        startup.cb = sizeof(startup);
        startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdInput = input.value;
        startup.hStdOutput = output.value;
        startup.hStdError = output.value;
        PROCESS_INFORMATION raw{};
        if (!CreateProcessAsUserW(restricted, executable.c_str(), command_buffer.data(),
            nullptr, nullptr, TRUE,
            CREATE_SUSPENDED | CREATE_NO_WINDOW,
            nullptr, workspace.c_str(), &startup, &raw))
            throw failure("CreateProcessAsUserW(runtime)", GetLastError());
        owned_handle process(raw.hProcess), thread(raw.hThread);
        owned_handle job(CreateJobObjectW(nullptr, nullptr));
        if (!job.value) throw failure("CreateJobObjectW", GetLastError());
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION info{};
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!SetInformationJobObject(job.value, JobObjectExtendedLimitInformation,
            &info, sizeof(info)))
            throw failure("SetInformationJobObject", GetLastError());
        if (!AssignProcessToJobObject(job.value, process.value))
        {
            TerminateProcess(process.value, 1);
            throw failure("AssignProcessToJobObject", GetLastError());
        }
        if (ResumeThread(thread.value) == static_cast<DWORD>(-1))
        {
            TerminateJobObject(job.value, 1);
            throw failure("ResumeThread", GetLastError());
        }
        const DWORD waited = WaitForSingleObject(process.value, 15000);
        if (waited != WAIT_OBJECT_0)
        {
            TerminateJobObject(job.value, 1);
            throw failure("WaitForSingleObject(runtime)", waited == WAIT_TIMEOUT ? WAIT_TIMEOUT : GetLastError());
        }
        DWORD exit_code = 0;
        if (!GetExitCodeProcess(process.value, &exit_code))
            throw failure("GetExitCodeProcess", GetLastError());
        return exit_code;
    }
    std::string load(const fs::path& path)
    {
        std::ifstream in(path, std::ios::binary);
        return {std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>()};
    }
}

int wmain(int argc, wchar_t** argv)
{
    // Standalone stress fixture: suppress Windows loader-failure popups.
    // Child processes inherit this mode; exit codes remain observable.
    SetErrorMode(GetErrorMode() |
        SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
    if (argc != 4)
    {
        std::wcerr << L"Usage: real_drive_runtime_test.exe <python.exe> <node.exe> <cmake.exe>\n";
        return 2;
    }
    try
    {
        const fs::path python = fs::canonical(argv[1]);
        const fs::path node = fs::canonical(argv[2]);
        const fs::path cmake = fs::canonical(argv[3]);
        for (const auto& tool : {python, node, cmake})
        {
            check(fs::is_regular_file(tool), "Runtime executable not found");
            check(tool.root_name() == L"C:" || tool.root_name() == L"D:",
                "Test must use actual C:/D: runtime");
        }
        const auto parent = fs::canonical(fs::path(argv[0]).parent_path());
        disposable temp{parent, parent / (L"hh_actual_runtime_" +
            std::to_wstring(GetCurrentProcessId()) + L"_" +
            std::to_wstring(GetTickCount64()))};
        temp.created = fs::create_directory(temp.root);
        check(temp.created, "Temp workspace fixture already exists");
        const auto workspace = temp.root / L"workspace";
        check(fs::create_directory(workspace), "Workspace creation failed");
        const auto outside = temp.root / L"outside";
        check(fs::create_directory(outside), "Outside creation failed");
        const auto outside_sentinel = outside / L"sentinel.txt";
        {
            std::ofstream out(outside_sentinel);
            out << "UNCHANGED";
        }

        auto sid_text = random_capability_sid();
        PSID raw_capability = nullptr;
        check(ConvertStringSidToSidW(sid_text.c_str(), &raw_capability) != FALSE,
            "ConvertStringSidToSidW(capability) failed");
        local capability{raw_capability};
        PSID raw_users = nullptr;
        check(ConvertStringSidToSidW(L"S-1-5-32-545", &raw_users) != FALSE,
            "ConvertStringSidToSidW(Users) failed");
        local users_sid{raw_users};

        // The existing BUILTIN\Users inherited RX ACEs on REAL C: and D:
        // are used unchanged. No SetNamedSecurityInfoW on either drive root.
        grant_workspace_only(workspace, raw_capability);
        std::cout << "REAL_DRIVE_ROOT_ACL_MUTATIONS=0\n";
        std::cout << "WORKSPACE_ONLY_ACL_MUTATIONS=1\n";
        std::cout << "RESTRICTING_SIDS=BUILTIN_USERS_PLUS_WORKSPACE_CAPABILITY\n";

        owned_handle normal;
        check(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE |
            TOKEN_ADJUST_DEFAULT | TOKEN_ASSIGN_PRIMARY,
            &normal.value) != FALSE, "OpenProcessToken failed");
        SID_AND_ATTRIBUTES sids[2]{};
        sids[0].Sid = raw_users;
        sids[1].Sid = raw_capability;
        owned_handle full;
        if (!CreateRestrictedToken(normal.value, DISABLE_MAX_PRIVILEGE,
            0, nullptr, 0, nullptr, 2, sids, &full.value))
            throw failure("CreateRestrictedToken(full)", GetLastError());
        check(IsTokenRestricted(full.value) != FALSE, "Missing full restricting SID");
        // Experiment on process/kernel objects only: use the same capability
        // and Users SIDs to give child-created objects a default DACL that
        // passes both normal + restricting SID checks. No drive ACL changed.
        DWORD required = 0;
        GetTokenInformation(normal.value, TokenUser, nullptr, 0, &required);
        std::vector<BYTE> user_info(required);
        check(GetTokenInformation(normal.value, TokenUser,
            user_info.data(), required, &required) != FALSE,
            "GetTokenInformation(TokenUser) failed");
        PSID caller_sid = reinterpret_cast<TOKEN_USER*>(user_info.data())->User.Sid;
        EXPLICIT_ACCESSW defaults[3]{};
        for (int i = 0; i < 3; ++i)
        {
            defaults[i].grfAccessPermissions = GENERIC_ALL;
            defaults[i].grfAccessMode = GRANT_ACCESS;
            defaults[i].Trustee.TrusteeForm = TRUSTEE_IS_SID;
            defaults[i].Trustee.TrusteeType = TRUSTEE_IS_USER;
            defaults[i].Trustee.ptstrName = static_cast<LPWSTR>(
                i == 0 ? caller_sid : i == 1 ? raw_users : raw_capability);
        }
        PACL default_acl = nullptr;
        const DWORD acl_status = SetEntriesInAclW(3, defaults, nullptr, &default_acl);
        if (acl_status) throw failure("SetEntriesInAclW(token default)", acl_status);
        local default_acl_guard{default_acl};
        TOKEN_DEFAULT_DACL default_info{};
        default_info.DefaultDacl = default_acl;
        if (!SetTokenInformation(full.value, TokenDefaultDacl,
            &default_info, sizeof(default_info)))
            throw failure("SetTokenInformation(TokenDefaultDacl)", GetLastError());
        std::cout << "TEST_TOKEN_DEFAULT_DACL=CALLER_USERS_CAPABILITY\n";
        {
            HANDLE impersonation_raw = nullptr;
            if (!DuplicateTokenEx(full.value, TOKEN_IMPERSONATE | TOKEN_QUERY,
                nullptr, SecurityImpersonation, TokenImpersonation, &impersonation_raw))
                throw failure("DuplicateTokenEx(executable RX)", GetLastError());
            owned_handle impersonation(impersonation_raw);
            check(ImpersonateLoggedOnUser(impersonation.value) != FALSE,
                "ImpersonateLoggedOnUser(executable RX) failed");
            auto report_executable = [&](const char* label, const fs::path& executable)
            {
                owned_handle executable_file(CreateFileW(executable.c_str(),
                    FILE_EXECUTE | FILE_READ_ATTRIBUTES,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr));
                const bool can_exec = executable_file.value != INVALID_HANDLE_VALUE;
                const DWORD last_error = can_exec ? 0 : GetLastError();
                std::cout << label << "_FILE_EXECUTE=" << can_exec <<
                    " ERROR=" << last_error << '\n';
            };
            report_executable("PYTHON", python);
            report_executable("NODE", node);
            report_executable("CMAKE", cmake);
            report_executable("KERNEL32_DLL", L"C:\\Windows\\System32\\kernel32.dll");
            HKEY registry_key = nullptr;
            const LSTATUS registry_status = RegOpenKeyExW(HKEY_LOCAL_MACHINE,
                L"SOFTWARE", 0, KEY_READ, &registry_key);
            if (registry_key) RegCloseKey(registry_key);
            std::cout << "HKLM_SOFTWARE_READ=" << (registry_status == ERROR_SUCCESS)
                << " ERROR=" << registry_status << '\n';
            check(RevertToSelf() != FALSE, "RevertToSelf(executable RX) failed");
        }
        auto check_tool = [&](const char* label, const fs::path& exe,
            const std::vector<std::wstring>& args, const fs::path& marker,
            bool should_mark) -> bool
        {
            const auto output = workspace / (std::string(label) + "_stdout.txt");
            try
            {
                const DWORD code = launch(full.value, exe, args, workspace, output);
                const auto out = load(output);
                const bool success = code == 0 &&
                    (!should_mark || fs::exists(marker));
                std::cout << label << "_EXIT=" << code << '\n';
                std::cout << label << "_MARKER=" << fs::exists(marker) << '\n';
                std::cout << label << "_STATUS=" << (success ? "PASS" : "FAIL") << '\n';
                std::cout << label << "_OUTPUT=" << out.substr(0, 400) << '\n';
                return success;
            }
            catch (const std::exception& e)
            {
                std::cout << label << "_STATUS=FAIL\n";
                std::cout << label << "_ERROR=" << e.what() << '\n';
                return false;
            }
        };
        const auto p_marker = workspace / L"python_marker.txt";
        const auto n_marker = workspace / L"node_marker.txt";
        const auto p_ok = check_tool("PYTHON", python, {
            L"-B", L"-c",
            L"import pathlib,sys; pathlib.Path(sys.argv[1]).write_text('PY_OK'); print(sys.version.split()[0])",
            p_marker.wstring()}, p_marker, true);
        const auto n_ok = check_tool("NODE", node, {
            L"-e",
            L"require('fs').writeFileSync(process.argv[1], 'NODE_OK'); console.log(process.version)",
            n_marker.wstring()}, n_marker, true);
        const auto c_ok = check_tool("CMAKE", cmake, {L"--version"}, {}, false);

        // Try only harmless operations on disposable outside sentinel.
        // NEVER request write access to a real system or user file.
        HANDLE token_copy = nullptr;
        if (!DuplicateTokenEx(full.value, TOKEN_IMPERSONATE | TOKEN_QUERY, nullptr,
            SecurityImpersonation, TokenImpersonation, &token_copy))
            throw failure("DuplicateTokenEx", GetLastError());
        owned_handle impersonation(token_copy);
        check(ImpersonateLoggedOnUser(impersonation.value) != FALSE,
            "ImpersonateLoggedOnUser failed");
        HANDLE external_read = CreateFileW(outside_sentinel.c_str(), GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        const bool outside_readable = external_read != INVALID_HANDLE_VALUE;
        if (outside_readable) CloseHandle(external_read);
        const bool deleted = DeleteFileW(outside_sentinel.c_str()) != FALSE;
        const DWORD delete_error = deleted ? 0 : GetLastError();
        check(RevertToSelf() != FALSE, "RevertToSelf failed");
        std::cout << "DISPOSABLE_OUTSIDE_READ=" << outside_readable << '\n';
        std::cout << "DISPOSABLE_OUTSIDE_DELETE_BLOCKED=" << !deleted << '\n';
        std::cout << "DISPOSABLE_OUTSIDE_DELETE_ERROR=" << delete_error << '\n';
        const bool success = p_ok && n_ok && c_ok && outside_readable && !deleted;
        std::cout << "REAL_DRIVE_RUNTIME_COMPATIBILITY=" << (success ? "PASS" : "FAIL") << '\n';
        std::cout << "STRICT_GLOBAL_BOUNDARY=NOT_PROVEN_USERS_SID_IS_SHARED\n";
        return success ? 0 : 1;
    }
    catch (const std::exception& e)
    {
        // No C: or D: drive-root ACL has ever been changed by this test.
        std::cerr << "REAL_DRIVE_RUNTIME_TEST_ERROR=" << e.what() << '\n';
        RevertToSelf();
        return 1;
    }
}
