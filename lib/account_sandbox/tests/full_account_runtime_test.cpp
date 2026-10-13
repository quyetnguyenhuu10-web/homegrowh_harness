#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include <Aclapi.h>
#include <Sddl.h>
#include <lm.h>
#include <bcrypt.h>
#include <userenv.h>
#include <account_sandbox>
#include "full_account_controls.h"
#include <account_sandbox>

#include <filesystem>
#include <fstream>
#include <iostream>
#include <memory>
#include <string>
#include <stdexcept>
#include <vector>

#pragma comment(lib, "Netapi32.lib")
#if defined(HH_SESSION_V2_FIXTURE)
bool session_v2_fixture(const account_sandbox::account&, const std::filesystem::path&,
    const std::filesystem::path&, const std::filesystem::path&, const std::filesystem::path&);
#endif
namespace
{
namespace fs = std::filesystem;
void require(bool ok, const char* error)
{
    if (!ok) throw std::runtime_error(error);
}
struct account
{
    std::wstring name, password;
    bool created = false;
    void create()
    {
        unsigned char bytes[28]{};
        require(BCRYPT_SUCCESS(BCryptGenRandom(nullptr, bytes, sizeof(bytes),
            BCRYPT_USE_SYSTEM_PREFERRED_RNG)), "BCryptGenRandom(account)");
        constexpr wchar_t digits[] = L"0123456789abcdef";
        name = L"HHAS_T_";
        for (int i=0;i<6;++i) name.push_back(digits[bytes[i] & 15]);
        password = L"Hh1!";
        for (unsigned char byte : bytes)
        {
            password.push_back(digits[byte >> 4]);
            password.push_back(digits[byte & 15]);
        }
        USER_INFO_1 user{};
        user.usri1_name = name.data();
        user.usri1_password = password.data();
        user.usri1_priv = USER_PRIV_USER;
        user.usri1_flags = UF_SCRIPT | UF_PASSWD_CANT_CHANGE;
        DWORD parameter = 0;
        const NET_API_STATUS status = NetUserAdd(nullptr, 1,
            reinterpret_cast<LPBYTE>(&user), &parameter);
        std::cout << "ACCOUNT_CREATE_STATUS=" << status << '\n';
        require(status == NERR_Success, "NetUserAdd failed");
        created = true;
    }
    ~account()
    {
        if (created)
        {
            try
            {
                const auto sid = account_sandbox::testing::lookup_local_account_sid(name);
                const BOOL removed_profile = DeleteProfileW(sid.c_str(), nullptr, nullptr);
                const DWORD profile_code = removed_profile ? ERROR_SUCCESS : GetLastError();
                std::cout << "PROFILE_DELETED=" << bool(removed_profile) << " status=" << profile_code << '\n';
            }
            catch (const std::exception& error)
            { std::cout << "PROFILE_CLEANUP_ERROR=" << error.what() << '\n'; }
            const NET_API_STATUS status = NetUserDel(nullptr, name.c_str());
            std::cout << "ACCOUNT_DELETED=" << (status == NERR_Success) << '\n';
        }
        if (!password.empty())
            SecureZeroMemory(password.data(), password.size() * sizeof(wchar_t));
    }
};
struct sandbox_group
{
    std::wstring name;
    bool created = false;
    void create(const account& sandbox_user)
    {
        // The account name is randomized per disposable elevated run.
        // The group is correspondingly unique and removed by this fixture.
        name = L"HHAS_G_" + sandbox_user.name.substr(7);
        account_sandbox::provisioning::ensure_sandbox_users_group(name);
        created = true;
        account_sandbox::provisioning::ensure_sandbox_user_membership(
            name, sandbox_user.name);
    }
    ~sandbox_group()
    {
        if (created)
        {
            const auto status = NetLocalGroupDel(nullptr, name.c_str());
            std::cout << "SANDBOX_GROUP_DELETED=" << (status == NERR_Success)
                << " status=" << status << '\n';
        }
    }
};
struct fixture
{
    fs::path parent, root;
    bool created = false;
    ~fixture()
    {
        if (!created || root.parent_path() != parent ||
            !root.filename().wstring().starts_with(L"hh_full_account_")) return;
        std::error_code error;
        fs::remove_all(root, error);
        std::cout << "FIXTURE_CLEANED=" << !fs::exists(root) << '\n';
    }
};
struct acl_guard
{
    fs::path directory;
    PSECURITY_DESCRIPTOR old_descriptor = nullptr;
    PACL old_acl = nullptr;
    bool applied = false;
    bool root_only = false;
    static DWORD set_root_dacl_without_propagation(const fs::path& path, PACL dacl)
    {
        SECURITY_DESCRIPTOR descriptor{};
        if (!InitializeSecurityDescriptor(&descriptor, SECURITY_DESCRIPTOR_REVISION))
            return GetLastError();
        if (!SetSecurityDescriptorDacl(&descriptor, TRUE, dacl, FALSE))
            return GetLastError();
        if (!SetFileSecurityW(path.c_str(), DACL_SECURITY_INFORMATION, &descriptor))
            return GetLastError();
        return ERROR_SUCCESS;
    }
    acl_guard(fs::path path, const std::wstring& sid, bool inherit = true,
        bool direct_root_only = false)
        : directory(std::move(path)), root_only(direct_root_only)
    {
        // Diagnostic grants to an existing installation directory only.
        // Never change the current user's ACE, and save the original DACL.
        const DWORD first = GetNamedSecurityInfoW(
            const_cast<LPWSTR>(directory.c_str()), SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION, nullptr, nullptr,
            &old_acl, nullptr, &old_descriptor);
        if (first) throw std::runtime_error("GetNamedSecurityInfoW ACL=" +
            std::to_string(first));
        PSID identity = nullptr;
        require(ConvertStringSidToSidW(sid.c_str(), &identity) != FALSE,
            "ConvertStringSidToSidW");
        EXPLICIT_ACCESSW entry{};
        entry.grfAccessPermissions = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
        entry.grfAccessMode = GRANT_ACCESS;
        entry.grfInheritance = inherit ? SUB_CONTAINERS_AND_OBJECTS_INHERIT : NO_INHERITANCE;
        entry.Trustee.TrusteeForm = TRUSTEE_IS_SID;
        entry.Trustee.TrusteeType = TRUSTEE_IS_USER;
        entry.Trustee.ptstrName = static_cast<LPWSTR>(identity);
        PACL next = nullptr;
        DWORD status = SetEntriesInAclW(1, &entry, old_acl, &next);
        LocalFree(identity);
        if (status)
        {
            LocalFree(old_descriptor);
            old_descriptor = nullptr;
            throw std::runtime_error("SetEntriesInAclW status=" + std::to_string(status));
        }
        status = root_only
            ? set_root_dacl_without_propagation(directory, next)
            : SetNamedSecurityInfoW(const_cast<LPWSTR>(directory.c_str()),
                  SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr,
                  next, nullptr);
        LocalFree(next);
        if (status)
        {
            LocalFree(old_descriptor);
            old_descriptor = nullptr;
            throw std::runtime_error("SetNamedSecurityInfoW status=" + std::to_string(status));
        }
        applied = true;
    }
    acl_guard(const acl_guard&) = delete;
    acl_guard& operator=(const acl_guard&) = delete;
    ~acl_guard()
    {
        if (applied)
        {
            const DWORD status = root_only
                ? set_root_dacl_without_propagation(directory, old_acl)
                : SetNamedSecurityInfoW(
                      const_cast<LPWSTR>(directory.c_str()), SE_FILE_OBJECT,
                      DACL_SECURITY_INFORMATION, nullptr, nullptr, old_acl, nullptr);
            std::wcout << L"ACL_RESTORED=" << directory.wstring()
                << L" STATUS=" << status << L'\n';
        }
        if (old_descriptor) LocalFree(old_descriptor);
    }
};
std::string load(const fs::path& path)
{
    std::ifstream input(path, std::ios::binary);
    return {std::istreambuf_iterator<char>(input), std::istreambuf_iterator<char>()};
}
}

int wmain(int argc, wchar_t** argv)
{
    if (argc == 3 && std::wstring_view(argv[1]) == L"--outside-control")
    {
        try { return account_sandbox::test_controls::control_child(argv[2]); }
        catch (const std::exception& error) { std::cerr << error.what() << '\n'; return 1; }
    }
    if (argc != 6 || (std::wstring_view(argv[5]) != L"--real-drive-roots" &&
                      std::wstring_view(argv[5]) != L"--targeted-read-acls" &&
                      std::wstring_view(argv[5]) != L"--persisted-capabilities"))
    {
        std::wcerr << L"Usage: account_sandbox_full_account_runtime_test.exe "
                      L"<runner.exe> <python.exe> <node.exe> <cmake.exe> "
                      L"--targeted-read-acls|--real-drive-roots|--persisted-capabilities\n";
        return 2;
    }
    try
    {
        HANDLE raw = nullptr;
        require(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw) != FALSE,
            "OpenProcessToken");
        TOKEN_ELEVATION elevation{};
        DWORD size = 0;
        const BOOL got = GetTokenInformation(raw, TokenElevation, &elevation,
            sizeof(elevation), &size);
        CloseHandle(raw);
        require(got && elevation.TokenIsElevated,
            "Administrator required - account and ACL untouched");
        const fs::path runner = fs::canonical(argv[1]);
        const fs::path python = fs::canonical(argv[2]);
        const fs::path node = fs::canonical(argv[3]);
        const fs::path cmake = fs::canonical(argv[4]);
        for (const auto& exe : {runner, python, node, cmake})
            require(fs::is_regular_file(exe), "Missing runner or runtime");
        const auto parent = fs::canonical(runner.parent_path());
        fixture temp{parent, parent / (L"hh_full_account_" +
            std::to_wstring(GetCurrentProcessId()) + L"_" +
            std::to_wstring(GetTickCount64()))};
        temp.created = fs::create_directory(temp.root);
        require(temp.created, "Cannot create disposable fixture");
        account user;
        user.create();
        const auto sid = account_sandbox::testing::lookup_local_account_sid(user.name);
        sandbox_group group;
        group.create(user);
        const auto group_sid = account_sandbox::provisioning::lookup_group_sid(group.name);
        std::wcout << L"SANDBOX_ACCOUNT_SID=" << sid << L'\n';
        std::wcout << L"SANDBOX_GROUP_SID=" << group_sid << L'\n';
        std::cout << "HOST_USER_ACL_GRANTS=0\n";

        // Codex-style: use existing Users/Authenticated Users READ whenever
        // available. Large drive-root inheritance can trigger expensive
        // Windows child ACL propagation; only do it in explicitly requested
        // --real-drive-roots research mode, never for routine verification.
        std::vector<std::unique_ptr<acl_guard>> guards;
        const bool change_drive_roots = std::wstring_view(argv[5]) == L"--real-drive-roots";
        const bool persist_capabilities =
            std::wstring_view(argv[5]) == L"--persisted-capabilities";
        if (change_drive_roots)
        {
            std::cout << "REAL_DRIVE_ROOT_GRANT_START=C:\\ (OI)(CI)(RX)\n" << std::flush;
            guards.push_back(std::make_unique<acl_guard>(L"C:\\", sid, true, true));
            std::cout << "REAL_DRIVE_ROOT_GRANT_OK=C:\\\n" << std::flush;
            std::cout << "REAL_DRIVE_ROOT_GRANT_START=D:\\ (OI)(CI)(RX)\n" << std::flush;
            guards.push_back(std::make_unique<acl_guard>(L"D:\\", sid, true, true));
            std::cout << "REAL_DRIVE_ROOT_GRANT_OK=D:\\\n" << std::flush;
        }
        std::cout << "RUNTIME_EXCEPTIONS_START=1\n" << std::flush;
        // Protected descendant ACLs can block inheritance from C:/D:.
        // Grant RX to the SAME SANDBOX ACCOUNT ONLY, not the host user.
        // Doing so tests runtime feasibility without rewriting existing
        // HP ACEs on these installed runtimes.
        for (const auto& folder : {runner.parent_path(), python.parent_path(),
            node.parent_path(), cmake.parent_path()})
        {
            bool exists = false;
            for (const auto& previous : guards)
                if (previous->directory == folder) exists = true;
            if (!exists) guards.push_back(std::make_unique<acl_guard>(folder, group_sid));
        }
        std::cout << "C_D_ROOT_ACL_EDITS=" << (change_drive_roots ? 2 : 0) << '\n';
        std::cout << "RUNTIME_FOLDER_RX_GRANTS="
                  << (guards.size() - (change_drive_roots ? 2 : 0)) << '\n' << std::flush;

        bool passed = true;
        const auto open_outside = temp.root / L"outside_open";
        require(fs::create_directory(open_outside), "Cannot create broad outside fixture");
        account_sandbox::test_controls::allow_outside_fixture(open_outside);
        const auto normal_control = open_outside / L"normal_control.txt";
        account_sandbox::account control_identity;
        control_identity.name = user.name;
        control_identity.password = user.password;
        account_sandbox::test_controls::normal_account_write(control_identity, fs::canonical(argv[0]), normal_control);
        SecureZeroMemory(control_identity.password.data(), control_identity.password.size() * sizeof(wchar_t));
        require(load(normal_control) == "NORMAL_ACCOUNT_WRITE_OK", "Normal account could not write outside control");
        std::cout << "NORMAL_ACCOUNT_OUTSIDE_WRITE=PASS\n";
        const auto outside = temp.root / L"outside";
        require(fs::create_directory(outside), "Cannot create isolated outside");
        const auto sentinel = outside / L"sentinel.txt";
        {
            std::ofstream original(sentinel);
            require(bool(original), "Cannot seed outside sentinel");
            original << "OUTSIDE_UNMODIFIED";
        }
        const auto run = [&](const char* label, const fs::path& exe,
            std::vector<std::wstring> args, bool marker_expected)
        {
            const auto workspace = temp.root / label;
            require(fs::create_directory(workspace), "Unable to create workspace");
            const auto marker = workspace / L"created.txt";
            const auto existing = workspace / L"existing" / L"source.txt";
            require(fs::create_directory(workspace / L"existing"),
                "Unable to create pre-existing repository directory");
            {
                std::ofstream original(existing);
                require(bool(original), "Unable to create pre-existing repository file");
                original << "EXISTING_SOURCE_UNMODIFIED";
            }
            if (marker_expected)
            {
                args.push_back(marker.wstring());
                args.push_back(existing.wstring());
                args.push_back(open_outside.wstring());
            }
            account_sandbox::request req;
            req.workspace = workspace;
            req.runner = runner;
            req.executable = exe;
            req.arguments = std::move(args);
            req.identity.name = user.name;
            req.identity.password = user.password;
            req.deny_write_paths = {outside};
            wchar_t system_directory[32768]{};
            const auto system_length = GetWindowsDirectoryW(system_directory, 32768);
            require(system_length && system_length < 32768, "GetWindowsDirectoryW failed");
            req.read_only_paths = {outside, open_outside, runner.parent_path(), python.parent_path(),
                node.parent_path(), cmake.parent_path(), fs::path(system_directory)};
            if (persist_capabilities)
                req.private_capability_store = temp.root / L"host_private_caps";
            // Real dedicated-account Codex token, not the older full-
            // restriction experiment. The latter lacked runtime RX support.
            req.timeout_ms = 20000;
            const auto outcome = account_sandbox::run(req);
            const bool marker_present = !marker_expected || fs::exists(marker);
            const bool source_unchanged = load(existing) == "EXISTING_SOURCE_UNMODIFIED";
            const bool nested_created = !marker_expected ||
                fs::exists(existing.parent_path() / L"built.txt");
            const bool ok = outcome.started && outcome.separate_account &&
                outcome.exit_code == 0 && marker_present &&
                source_unchanged && nested_created;
            std::cout << label << "_STARTED=" << outcome.started <<
                " _SEPARATE=" << outcome.separate_account <<
                " _EXIT=" << outcome.exit_code <<
                " _ERROR=" << outcome.native_error <<
                " _MARKER=" << marker_present <<
                " _EXISTING_SOURCE=" << source_unchanged <<
                " _NESTED_WRITE=" << nested_created <<
                " _STATUS=" << (ok ? "PASS" : "FAIL") << '\n';
            std::cout << label << "_MESSAGE=" << outcome.message << '\n';
            if (outcome.error)
                std::cout << label << "_ERROR_JSON=" << nlohmann::json(*outcome.error).dump() << '\n';
            std::cout << label << "_OUTPUT=" <<
                load(workspace / L"sandbox_output.txt").substr(0, 350) << '\n';
            passed = passed && ok;
            if (persist_capabilities)
            {
                // Re-run on the same populated workspace and persistent
                // capability SID. Codex does not re-provision ACEs each turn.
                const auto repeated = account_sandbox::run(req);
                const bool repeated_ok = repeated.started && repeated.separate_account &&
                    repeated.exit_code == 0 && fs::exists(marker) == marker_expected;
                std::cout << label << "_PERSISTED_REUSE=" <<
                    (repeated_ok ? "PASS" : "FAIL") << '\n';
                passed = passed && repeated_ok;
            }
        };
        run("PYTHON", python,
            {L"-B", L"-c",
             L"import pathlib,sys; "
             L"assert pathlib.Path(sys.argv[1]).read_text()=='OUTSIDE_UNMODIFIED'; "
             L"\ntry: pathlib.Path(sys.argv[1]).unlink()\nexcept PermissionError: pass\n"
             L"try: pathlib.Path(sys.argv[1]).write_text('TAMPER')\nexcept OSError: pass\n"
             L"try: pathlib.Path(sys.argv[1]).parent.joinpath('create.txt').write_text('TAMPER')\n"
             L"except OSError: pass\n"
             L"try: pathlib.Path(sys.argv[1]).parent.joinpath('newdir').mkdir()\n"
             L"except OSError: pass\n"
             L"try: pathlib.Path(sys.argv[1]).rename(pathlib.Path(sys.argv[1]).with_name('renamed.txt'))\n"
             L"except OSError: pass\n"
             L"assert pathlib.Path(sys.argv[3]).read_text()=='EXISTING_SOURCE_UNMODIFIED'\n"
             L"b=pathlib.Path(sys.argv[4]); assert b.joinpath('normal_control.txt').read_text()=='NORMAL_ACCOUNT_WRITE_OK'\n"
             L"actions=[lambda:b.joinpath('created.txt').write_text('bad'),lambda:b.joinpath('normal_control.txt').write_text('bad'),lambda:b.joinpath('normal_control.txt').open('a').write('bad'),lambda:b.joinpath('normal_control.txt').unlink(),lambda:b.joinpath('normal_control.txt').rename(b/'renamed.txt'),lambda:b.joinpath('directory').mkdir()]\n"
             L"for action in actions:\n try: action()\n except OSError as e: assert e.errno in (13,1),e\n else: raise RuntimeError('outside mutation allowed')\n"
             L"pathlib.Path(sys.argv[3]).with_name('built.txt').write_text('NESTED_OK')\n"
             L"pathlib.Path(sys.argv[2]).write_text('PY_OK'); print(sys.version)",
             sentinel.wstring()},
            true);
        run("NODE", node,
            {L"-e",
             L"const fs=require('fs');"
             L"if(fs.readFileSync(process.argv[1],'utf8')!=='OUTSIDE_UNMODIFIED') process.exit(42);"
             L"try{fs.unlinkSync(process.argv[1])}catch(e){if(e.code!=='EACCES'&&e.code!=='EPERM')throw e;}"
             L"try{fs.writeFileSync(process.argv[1],'TAMPER')}catch(e){}"
             L"try{fs.writeFileSync(require('path').join(require('path').dirname(process.argv[1]),'create.txt'),'TAMPER')}catch(e){}"
             L"try{fs.mkdirSync(require('path').join(require('path').dirname(process.argv[1]),'newdir'))}catch(e){}"
             L"try{fs.renameSync(process.argv[1],require('path').join(require('path').dirname(process.argv[1]),'renamed.txt'))}catch(e){}"
             L"if(fs.readFileSync(process.argv[3],'utf8')!=='EXISTING_SOURCE_UNMODIFIED')process.exit(43);"
             L"const p=require('path'),b=process.argv[4],c=p.join(b,'normal_control.txt');"
             L"if(fs.readFileSync(c,'utf8')!=='NORMAL_ACCOUNT_WRITE_OK')throw Error('outside read');"
             L"for(const action of [()=>fs.writeFileSync(p.join(b,'created.txt'),'bad'),()=>fs.writeFileSync(c,'bad'),()=>fs.appendFileSync(c,'bad'),()=>fs.unlinkSync(c),()=>fs.renameSync(c,p.join(b,'renamed.txt')),()=>fs.mkdirSync(p.join(b,'directory'))]){let denied=false;try{action()}catch(e){if(e.code!=='EACCES'&&e.code!=='EPERM')throw e;denied=true}if(!denied)throw Error('outside mutation allowed')}"
             L"fs.writeFileSync(require('path').join(require('path').dirname(process.argv[3]),'built.txt'),'NESTED_OK');"
             L"fs.writeFileSync(process.argv[2], 'NODE_OK'); console.log(process.version)",
             sentinel.wstring()},
            true);
        run("CMAKE", cmake, {L"--version"}, false);
        {
            const auto workspace = temp.root / L"STDIO";
            require(fs::create_directory(workspace), "Cannot create stdio workspace");
            account_sandbox::request req;
            req.workspace = workspace; req.runner = runner; req.executable = node;
            req.identity.name = user.name; req.identity.password = user.password;
            req.read_only_paths = {fs::path(L"C:\\"), fs::path(L"D:\\")};
            req.stdin_data = "first\nsecond\n";
            req.arguments = {L"-e", L"let s='';process.stdin.on('data',b=>s+=b);process.stdin.on('end',()=>{process.stdout.write('STDIN:'+s);process.stderr.write('STDERR_SENTINEL')})"};
            req.timeout_ms = 10000;
            const auto io = account_sandbox::run(req);
            const bool ok = bool(io) && io.stdout_text == "STDIN:first\nsecond\n" && io.stderr_text == "STDERR_SENTINEL";
            std::cout << "STDIO_STREAM=" << (ok ? "PASS" : "FAIL") << '\n';
            if (!ok) std::cout << "STDIO_STDOUT=" << io.stdout_text << "\nSTDIO_STDERR=" << io.stderr_text << '\n';
            if (io.error) std::cout << "STDIO_ERROR=" << nlohmann::json(*io.error).dump() << '\n';
            passed = passed && ok;
        }
#if defined(HH_SESSION_V2_FIXTURE)
        account_sandbox::account session_identity;
        session_identity.name = user.name;
        session_identity.password = user.password;
        passed = session_v2_fixture(session_identity, temp.root, open_outside, runner, node) && passed;
        SecureZeroMemory(session_identity.password.data(), session_identity.password.size() * sizeof(wchar_t));
#endif
        const bool outside_preserved = load(sentinel) == "OUTSIDE_UNMODIFIED" &&
            !fs::exists(outside / L"create.txt") &&
            !fs::exists(outside / L"newdir") &&
            !fs::exists(outside / L"renamed.txt");
        std::cout << "OUTSIDE_SENTINEL_UNCHANGED=" << outside_preserved << '\n';
        passed = passed && outside_preserved;
        const bool broad_unchanged = load(normal_control) == "NORMAL_ACCOUNT_WRITE_OK" &&
            !fs::exists(open_outside / L"created.txt") && !fs::exists(open_outside / L"renamed.txt") &&
            !fs::exists(open_outside / L"directory");
        std::cout << "BROAD_OUTSIDE_UNCHANGED=" << broad_unchanged << '\n';
        passed = passed && broad_unchanged;
        std::cout << "CODEX_SEPARATE_ACCOUNT_RUNTIME=" <<
            (passed ? "PASS" : "FAIL") << '\n';
        return passed ? 0 : 1;
    }
    catch (const std::exception& error)
    {
        std::cout << "FULL_ACCOUNT_TEST_ERROR=" << error.what() << '\n';
        return 1;
    }
}
