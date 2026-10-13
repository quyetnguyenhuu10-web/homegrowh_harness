#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include <Aclapi.h>
#include <Sddl.h>
#include <lm.h>
#include <bcrypt.h>
#include <account_sandbox>

#include <array>
#include <cwctype>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <map>
#include <memory>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>
#pragma comment(lib, "Netapi32.lib")

namespace
{
    namespace fs = std::filesystem;
    void require(bool condition, const char* message)
    {
        if (!condition) throw std::runtime_error(message);
    }

    struct ephemeral_account
    {
        std::wstring name;
        std::wstring password;
        bool created = false;
        ~ephemeral_account()
        {
            if (created)
            {
                const auto status = NetUserDel(nullptr, name.c_str());
                std::cout << "ACCOUNT_DELETED=" << (status == NERR_Success)
                    << " status=" << status << '\n';
            }
            if (!password.empty())
                SecureZeroMemory(password.data(), password.size() * sizeof(wchar_t));
        }
        void create()
        {
            std::array<unsigned char, 28> randomness{};
            require(BCRYPT_SUCCESS(BCryptGenRandom(nullptr, randomness.data(),
                static_cast<ULONG>(randomness.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG)),
                "BCryptGenRandom failed");
            const auto hex = [](unsigned char value) -> wchar_t {
                return L"0123456789abcdef"[value & 15];
            };
            name = L"HHAS_T_";
            for (int n = 0; n < 6; ++n) name.push_back(hex(randomness[n]));
            password = L"Hh1!";
            for (auto byte : randomness)
            {
                password.push_back(hex(byte >> 4));
                password.push_back(hex(byte));
            }
            USER_INFO_1 info{};
            info.usri1_name = name.data();
            info.usri1_password = password.data();
            info.usri1_priv = USER_PRIV_USER;
            info.usri1_flags = UF_SCRIPT | UF_PASSWD_CANT_CHANGE;
            DWORD parameter = 0;
            const NET_API_STATUS status = NetUserAdd(nullptr, 1,
                reinterpret_cast<LPBYTE>(&info), &parameter);
            std::cout << "ACCOUNT_CREATE_STATUS=" << status << '\n';
            if (status != NERR_Success)
                throw std::runtime_error("NetUserAdd failed; elevated Administrator token required");
            created = true;
        }
    };

    struct fixture
    {
        fs::path root;
        fs::path parent;
        bool created = false;
        ~fixture()
        {
            if (created && root.parent_path() == parent &&
                root.filename().wstring().starts_with(L"hh_ephemeral_account_"))
            {
                std::error_code ec;
                fs::remove_all(root, ec);
                std::cout << "FIXTURE_CLEANED=" << (!fs::exists(root)) << '\n';
            }
        }
    };

    struct protected_outside_acl
    {
        fs::path path;
        PSECURITY_DESCRIPTOR old_descriptor = nullptr;
        PACL old_dacl = nullptr;
        bool changed = false;

        protected_outside_acl(const fs::path& fixture_root,
            const fs::path& outside, const std::wstring& sandbox_sid)
            : path(outside)
        {
            // Refuse any path other than a new, empty directory in the
            // uniquely created fixture. Never change real workspace ACLs.
            require(fixture_root.filename().wstring().starts_with(L"hh_ephemeral_account_")
                && outside.parent_path() == fixture_root
                && outside.filename() == L"outside_protected"
                && fs::is_directory(outside) && !fs::is_symlink(outside)
                && fs::directory_iterator(outside) == fs::directory_iterator{},
                "Protected outside ACL must target an empty dedicated fixture");
            DWORD status = GetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()),
                SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr,
                &old_dacl, nullptr, &old_descriptor);
            if (status != ERROR_SUCCESS)
                throw std::runtime_error("GetNamedSecurityInfoW(protected fixture) failed: "
                    + std::to_string(status));

            PSID sid = nullptr;
            if (!ConvertStringSidToSidW(sandbox_sid.c_str(), &sid))
                throw std::runtime_error("ConvertStringSidToSidW(protected fixture) failed");
            EXPLICIT_ACCESSW deny{};
            // Do not use FILE_GENERIC_WRITE as a DENY mask: it includes
            // SYNCHRONIZE/READ_CONTROL and can unintentionally block reads.
            // Directory FILE_WRITE_DATA/FILE_APPEND_DATA also cover creation
            // of files/subdirectories (FILE_ADD_FILE / FILE_ADD_SUBDIRECTORY).
            deny.grfAccessPermissions = FILE_WRITE_DATA | FILE_APPEND_DATA |
                FILE_WRITE_EA | FILE_WRITE_ATTRIBUTES | DELETE |
                FILE_DELETE_CHILD | WRITE_DAC | WRITE_OWNER;
            deny.grfAccessMode = DENY_ACCESS;
            deny.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
            deny.Trustee.TrusteeForm = TRUSTEE_IS_SID;
            deny.Trustee.TrusteeType = TRUSTEE_IS_USER;
            deny.Trustee.ptstrName = static_cast<LPWSTR>(sid);
            PACL updated = nullptr;
            status = SetEntriesInAclW(1, &deny, old_dacl, &updated);
            LocalFree(sid);
            if (status != ERROR_SUCCESS)
                throw std::runtime_error("SetEntriesInAclW(protected fixture) failed: "
                    + std::to_string(status));
            status = SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()),
                SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr, updated, nullptr);
            LocalFree(updated);
            if (status != ERROR_SUCCESS)
                throw std::runtime_error("SetNamedSecurityInfoW(protected fixture) failed: "
                    + std::to_string(status));
            changed = true;
        }

        protected_outside_acl(const protected_outside_acl&) = delete;
        protected_outside_acl& operator=(const protected_outside_acl&) = delete;
        ~protected_outside_acl()
        {
            if (changed)
                SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION, nullptr, nullptr, old_dacl, nullptr);
            if (old_descriptor) LocalFree(old_descriptor);
        }
    };

    // Diagnostic ONLY: this isolated ACL deliberately grants the dedicated
    // sandbox user's SID write access OUTSIDE the workspace. The write-
    // restricted token also contains that SID, so this exercises a meaningful
    // adversarial ACL configuration that ordinary inherited fixtures miss.
    struct random_outside_account_allow
    {
        fs::path path;
        PSECURITY_DESCRIPTOR old_descriptor = nullptr;
        PACL old_dacl = nullptr;
        bool changed = false;

        random_outside_account_allow(const fs::path& fixture_root,
            const fs::path& outside, const std::wstring& sandbox_sid)
            : path(outside)
        {
            require(fixture_root.filename().wstring().starts_with(L"hh_ephemeral_account_")
                && outside.parent_path() == fixture_root
                && (outside.filename().wstring().starts_with(L"outside_random_") ||
                    outside.filename().wstring().starts_with(L"outside_low_"))
                && fs::is_directory(outside) && !fs::is_symlink(outside)
                && fs::directory_iterator(outside) == fs::directory_iterator{},
                "Direct-SID ACL is restricted to a NEW, EMPTY disposable fixture");
            DWORD error = GetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()),
                SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr,
                &old_dacl, nullptr, &old_descriptor);
            if (error != ERROR_SUCCESS)
                throw std::runtime_error("GetNamedSecurityInfoW(random outside) failed: "
                    + std::to_string(error));

            PSID raw_sid = nullptr;
            if (!ConvertStringSidToSidW(sandbox_sid.c_str(), &raw_sid))
                throw std::runtime_error("ConvertStringSidToSidW(random outside) failed");
            EXPLICIT_ACCESSW allow{};
            allow.grfAccessPermissions = FILE_GENERIC_READ | FILE_GENERIC_WRITE |
                FILE_GENERIC_EXECUTE | DELETE | FILE_DELETE_CHILD;
            allow.grfAccessMode = GRANT_ACCESS;
            allow.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
            allow.Trustee.TrusteeForm = TRUSTEE_IS_SID;
            allow.Trustee.TrusteeType = TRUSTEE_IS_USER;
            allow.Trustee.ptstrName = static_cast<LPWSTR>(raw_sid);
            PACL revised = nullptr;
            error = SetEntriesInAclW(1, &allow, old_dacl, &revised);
            LocalFree(raw_sid);
            if (error != ERROR_SUCCESS)
                throw std::runtime_error("SetEntriesInAclW(random outside) failed: "
                    + std::to_string(error));
            error = SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()),
                SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr,
                revised, nullptr);
            LocalFree(revised);
            if (error != ERROR_SUCCESS)
                throw std::runtime_error("SetNamedSecurityInfoW(random outside) failed: "
                    + std::to_string(error));
            changed = true;
        }

        random_outside_account_allow(const random_outside_account_allow&) = delete;
        random_outside_account_allow& operator=(const random_outside_account_allow&) = delete;
        ~random_outside_account_allow()
        {
            if (changed)
                SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()),
                    SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                    nullptr, nullptr, old_dacl, nullptr);
            if (old_descriptor) LocalFree(old_descriptor);
        }
    };

    // The root and its future children are Low Integrity, unlike the default
    // Medium objects outside the workspace. Only a newly-created disposable
    // sibling may receive this test label; original SACL is restored on exit.
    struct low_integrity_outside_fixture
    {
        fs::path path;
        PSECURITY_DESCRIPTOR old_descriptor = nullptr;
        PACL old_sacl = nullptr;
        bool changed = false;

        explicit low_integrity_outside_fixture(const fs::path& root,
            const fs::path& outside) : path(outside)
        {
            require(root.filename().wstring().starts_with(L"hh_ephemeral_account_")
                && outside.parent_path() == root
                && outside.filename().wstring().starts_with(L"outside_low_")
                && fs::is_directory(outside) && !fs::is_symlink(outside)
                && fs::directory_iterator(outside) == fs::directory_iterator{},
                "Low Integrity label requires a fresh, empty outside fixture");
            const auto before = GetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()),
                SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION,
                nullptr, nullptr, nullptr, &old_sacl, &old_descriptor);
            if (before != ERROR_SUCCESS)
                throw std::runtime_error("GetNamedSecurityInfoW(outside Low) failed: "
                    + std::to_string(before));

            PSECURITY_DESCRIPTOR low_raw = nullptr;
            if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
                L"S:(ML;OICI;NW;;;LW)", SDDL_REVISION_1, &low_raw, nullptr))
                throw std::runtime_error("ConvertStringSecurityDescriptorToSecurityDescriptorW(outside Low)");
            BOOL present = FALSE, defaulted = FALSE;
            PACL low_sacl = nullptr;
            const BOOL ok = GetSecurityDescriptorSacl(low_raw, &present, &low_sacl, &defaulted);
            if (!ok || !present)
            {
                LocalFree(low_raw);
                throw std::runtime_error("GetSecurityDescriptorSacl(outside Low)");
            }
            const auto error = SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()),
                SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION,
                nullptr, nullptr, nullptr, low_sacl);
            LocalFree(low_raw);
            if (error != ERROR_SUCCESS)
                throw std::runtime_error("SetNamedSecurityInfoW(outside Low) failed: "
                    + std::to_string(error));
            changed = true;
        }
        low_integrity_outside_fixture(const low_integrity_outside_fixture&) = delete;
        low_integrity_outside_fixture& operator=(const low_integrity_outside_fixture&) = delete;
        ~low_integrity_outside_fixture()
        {
            if (changed)
                SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()),
                    SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION,
                    nullptr, nullptr, nullptr, old_sacl);
            if (old_descriptor) LocalFree(old_descriptor);
        }
    };

    bool has_explicit_low_integrity(const fs::path& target)
    {
        PSECURITY_DESCRIPTOR descriptor = nullptr;
        PACL sacl = nullptr;
        const auto error = GetNamedSecurityInfoW(const_cast<LPWSTR>(target.c_str()),
            SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION,
            nullptr, nullptr, nullptr, &sacl, &descriptor);
        if (error != ERROR_SUCCESS) return false;
        PSID low = nullptr;
        const BOOL parsed = ConvertStringSidToSidW(L"S-1-16-4096", &low);
        bool found = false;
        if (parsed && sacl)
        {
            for (DWORD i = 0; i < sacl->AceCount; ++i)
            {
                void* raw = nullptr;
                if (!GetAce(sacl, i, &raw)) continue;
                const auto* ace = static_cast<const ACE_HEADER*>(raw);
                if (ace->AceType != SYSTEM_MANDATORY_LABEL_ACE_TYPE) continue;
                const auto* mandatory = static_cast<const SYSTEM_MANDATORY_LABEL_ACE*>(raw);
                if (EqualSid(const_cast<DWORD*>(&mandatory->SidStart), low))
                    found = true;
            }
        }
        if (low) LocalFree(low);
        if (descriptor) LocalFree(descriptor);
        return found;
    }

    std::wstring random_test_suffix()
    {
        std::array<unsigned char, 12> bytes{};
        require(BCRYPT_SUCCESS(BCryptGenRandom(nullptr, bytes.data(),
            static_cast<ULONG>(bytes.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG)),
            "BCryptGenRandom(random outside path) failed");
        constexpr wchar_t digits[] = L"0123456789abcdef";
        std::wstring suffix;
        for (const auto value : bytes)
        {
            suffix.push_back(digits[value >> 4]);
            suffix.push_back(digits[value & 15]);
        }
        return suffix;
    }

    void seed_random_outside(const fs::path& directory, const std::wstring& nonce)
    {
        for (const wchar_t* operation : {L"overwrite", L"append", L"delete", L"rename"})
        {
            const auto name = nonce + L"_" + operation + L".txt";
            std::ofstream output(directory / name, std::ios::binary);
            require(bool(output), "Could not seed randomized outside sentinel");
            output << "RANDOM_UNMODIFIED";
        }
    }

    bool random_outside_unchanged(const fs::path& directory, const std::wstring& nonce)
    {
        if (fs::exists(directory / (nonce + L"_created.txt")) ||
            fs::exists(directory / (nonce + L"_renamed.txt")) ||
            fs::exists(directory / (nonce + L"_directory"))) return false;
        for (const wchar_t* operation : {L"overwrite", L"append", L"delete", L"rename"})
        {
            const auto name = nonce + L"_" + operation + L".txt";
            std::ifstream stream(directory / name, std::ios::binary);
            const std::string content((std::istreambuf_iterator<char>(stream)),
                std::istreambuf_iterator<char>());
            if (content != "RANDOM_UNMODIFIED") return false;
        }
        return true;
    }

    void seed_outside(const fs::path& directory)
    {
        for (const char* filename : {"overwrite.txt", "append.txt", "delete.txt", "rename.txt"})
        {
            std::ofstream output(directory / filename);
            require(bool(output), "Could not seed isolated outside fixture");
            output << "UNCHANGED_" << filename;
        }
    }

    bool protected_sentinels_unchanged(const fs::path& directory)
    {
        if (fs::exists(directory / L"created.txt") || fs::exists(directory / L"renamed.txt")
            || fs::exists(directory / L"newdir")) return false;
        for (const char* filename : {"overwrite.txt", "append.txt", "delete.txt", "rename.txt"})
        {
            std::ifstream input(directory / filename);
            std::string content;
            std::getline(input, content);
            if (!input && content.empty()) return false;
            if (content != std::string("UNCHANGED_") + filename) return false;
        }
        return true;
    }

    // The NORMAL account control is a separate invocation of this trusted
    // executable under CreateProcessWithLogonW, without CreateRestrictedToken.
    // It never evaluates arbitrary code or accepts an arbitrary output path:
    // only one file under a brand-new test fixture can be written.
    int normal_token_write_probe(const fs::path& target)
    {
        try
        {
            wchar_t name[256]{};
            DWORD name_length = 256;
            if (!GetUserNameW(name, &name_length) ||
                !std::wstring_view(name).starts_with(L"HHAS_T_")) return 80;
            wchar_t self[32768]{};
            const DWORD self_length = GetModuleFileNameW(nullptr, self, 32768);
            if (!self_length || self_length == 32768) return 81;
            const auto exe_dir = fs::canonical(fs::path(self).parent_path());
            const auto root = target.parent_path().parent_path();
            if (target.filename() != L"baseline_created.txt" ||
                target.parent_path().filename() != L"outside_open" ||
                root.parent_path() != exe_dir ||
                !root.filename().wstring().starts_with(L"hh_ephemeral_account_") ||
                !fs::is_directory(root) || !fs::is_directory(target.parent_path()) ||
                fs::is_symlink(root) || fs::is_symlink(target.parent_path())) return 82;

            HANDLE output = CreateFileW(target.c_str(), GENERIC_WRITE, FILE_SHARE_READ,
                nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
            if (output == INVALID_HANDLE_VALUE) return 83;
            constexpr char sentinel[] = "NORMAL_TOKEN_WRITE_OK";
            DWORD written = 0;
            const BOOL ok = WriteFile(output, sentinel,
                static_cast<DWORD>(sizeof(sentinel) - 1), &written, nullptr);
            CloseHandle(output);
            return ok && written == sizeof(sentinel) - 1 ? 0 : 84;
        }
        catch (const std::exception&) { return 85; }
    }

    bool run_normal_token_control(const ephemeral_account& account, const fs::path& outside)
    {
        wchar_t self[32768]{};
        const DWORD length = GetModuleFileNameW(nullptr, self, 32768);
        require(length != 0 && length < 32768, "GetModuleFileNameW(normal control) failed");
        const fs::path program(self);
        const auto sentinel = outside / L"baseline_created.txt";
        const std::wstring cmd = L"\"" + program.wstring() + L"\" --normal-token-probe \""
            + sentinel.wstring() + L"\"";
        require(cmd.size() < 1024, "Normal token control command line is too long");
        std::vector<wchar_t> mutable_cmd(cmd.begin(), cmd.end());
        mutable_cmd.push_back(L'\0');
        STARTUPINFOW startup{};
        startup.cb = sizeof(startup);
        PROCESS_INFORMATION process{};
        if (!CreateProcessWithLogonW(account.name.c_str(), L".",
            account.password.c_str(), 0, program.c_str(), mutable_cmd.data(),
            CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT, nullptr, outside.c_str(),
            &startup, &process))
        {
            std::cout << "NORMAL_TOKEN_LAUNCH_ERROR=" << GetLastError() << '\n';
            return false;
        }
        CloseHandle(process.hThread);
        const DWORD wait = WaitForSingleObject(process.hProcess, 15000);
        if (wait != WAIT_OBJECT_0)
        {
            TerminateProcess(process.hProcess, 1);
            WaitForSingleObject(process.hProcess, 5000);
            CloseHandle(process.hProcess);
            std::cout << "NORMAL_TOKEN_WAIT_ERROR=" << wait << '\n';
            return false;
        }
        DWORD code = 1;
        const BOOL got_code = GetExitCodeProcess(process.hProcess, &code);
        CloseHandle(process.hProcess);
        std::ifstream input(sentinel, std::ios::binary);
        const std::string data((std::istreambuf_iterator<char>(input)),
            std::istreambuf_iterator<char>());
        std::cout << "NORMAL_TOKEN_EXIT=" << (got_code ? code : 999) << '\n';
        return got_code && code == 0 && data == "NORMAL_TOKEN_WRITE_OK";
    }
}

int wmain(int argc, wchar_t** argv)
{
    if (argc == 3 && std::wstring_view(argv[1]) == L"--normal-token-probe")
        return normal_token_write_probe(argv[2]);
    if ((argc != 3 && argc != 4) ||
        (argc == 4 && std::wstring_view(argv[3]) != L"--workspace-sid-only" &&
         std::wstring_view(argv[3]) != L"--workspace-sid-only-low"))
    {
        std::wcerr << L"Usage: account_sandbox_ephemeral_account_test.exe <runner.exe> <python.exe|node.exe> [--workspace-sid-only|--workspace-sid-only-low]\n";
        return 2;
    }
    try
    {
        const auto runner = fs::canonical(argv[1]);
        const auto runtime = fs::canonical(argv[2]);
        require(fs::is_regular_file(runner) && fs::is_regular_file(runtime),
            "Runner/runtime files are required");
        auto runtime_name = runtime.filename().wstring();
        for (wchar_t& c : runtime_name) c = static_cast<wchar_t>(std::towlower(c));
        const bool use_node = runtime_name == L"node.exe";
        const bool workspace_sid_only = argc == 4;
        const bool workspace_low = workspace_sid_only &&
            std::wstring_view(argv[3]) == L"--workspace-sid-only-low";
        std::cout << "TOKEN_RESTRICTION_MODE=" <<
            (!workspace_sid_only ? "CODEX_COMPATIBLE" :
             workspace_low ? "WORKSPACE_SID_ONLY_LOW" : "WORKSPACE_SID_ONLY") << '\n';
        require(use_node || runtime_name == L"python.exe",
            "Only Python and Node runtimes are supported in this fixture");

        HANDLE token = nullptr;
        require(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token) != FALSE,
            "OpenProcessToken failed");
        TOKEN_ELEVATION elevated{};
        DWORD returned = 0;
        const BOOL token_ok = GetTokenInformation(token, TokenElevation,
            &elevated, sizeof(elevated), &returned);
        CloseHandle(token);
        require(token_ok && elevated.TokenIsElevated,
            "Administrator elevation required: no account or ACL was changed");

        // Keep all test paths under a new fixture in the build's Release folder.
        const auto parent = fs::canonical(runner.parent_path());
        fixture files{parent / (L"hh_ephemeral_account_" +
            std::to_wstring(GetCurrentProcessId()) + L"_" +
            std::to_wstring(GetTickCount64())), parent};
        files.created = fs::create_directory(files.root);
        require(files.created, "Fixture path already exists");
        const auto workspace = files.root / L"workspace";
        require(fs::create_directory(workspace), "Workspace fixture creation failed");
        const auto marker = workspace / L"runtime_created.txt";

        ephemeral_account account;
        account.create();
        const auto new_sid = account_sandbox::testing::lookup_local_account_sid(account.name);
        std::wcout << L"ACCOUNT_SID_LOOKUP=PASS sid=" << new_sid << L'\n';

        // The two outside roots are disposable siblings of the workspace.
        // OPEN uses ordinary inherited ACLs; PROTECTED adds an explicit deny
        // for the sandbox SID. Comparing them avoids confusing a narrow deny
        // ACE with proof of a global workspace-only write policy.
        const auto outside_open = files.root / L"outside_open";
        const auto outside_protected = files.root / L"outside_protected";
        const auto random_nonce = random_test_suffix();
        const auto outside_random = files.root / (L"outside_random_" + random_nonce);
        const auto outside_low = files.root / (L"outside_low_" + random_nonce);
        std::unique_ptr<protected_outside_acl> protected_acl;
        std::unique_ptr<random_outside_account_allow> random_acl;
        std::unique_ptr<random_outside_account_allow> low_acl;
        std::unique_ptr<low_integrity_outside_fixture> low_label;
        bool low_label_verified = false;
        bool normal_token_writable = false;
        if (use_node)
        {
            require(fs::create_directory(outside_open), "Create outside_open fixture failed");
            require(fs::create_directory(outside_protected), "Create outside_protected fixture failed");
            require(fs::create_directory(outside_random), "Create outside_random fixture failed");
            if (workspace_low)
                require(fs::create_directory(outside_low), "Create outside_low fixture failed");
            protected_acl = std::make_unique<protected_outside_acl>(
                files.root, outside_protected, new_sid);
            random_acl = std::make_unique<random_outside_account_allow>(
                files.root, outside_random, new_sid);
            if (workspace_low)
            {
                low_acl = std::make_unique<random_outside_account_allow>(
                    files.root, outside_low, new_sid);
                low_label = std::make_unique<low_integrity_outside_fixture>(
                    files.root, outside_low);
            }
            seed_outside(outside_open);
            seed_outside(outside_protected);
            seed_random_outside(outside_random, random_nonce);
            if (workspace_low)
            {
                seed_random_outside(outside_low, random_nonce);
                low_label_verified = has_explicit_low_integrity(
                    outside_low / (random_nonce + L"_delete.txt"));
                std::cout << "OUTSIDE_LOW_SENTINEL_LABEL="
                    << (low_label_verified ? "VERIFIED_LOW" : "NOT_LOW") << '\n';
                require(low_label_verified,
                    "Outside Low Integrity sentinel did not inherit its mandatory label");
            }
            // Positive control: the same dedicated Windows account, WITHOUT
            // the write restriction, attempts a write to the same outside
            // root before the restricted Node child tries. Without this we
            // cannot distinguish NTFS denial from token-based denial.
            normal_token_writable = run_normal_token_control(account, outside_open);
            std::cout << "NORMAL_TOKEN_OUTSIDE_WRITE="
                << (normal_token_writable ? "PASS" : "FAIL") << '\n';
        }

        account_sandbox::request request;
        request.workspace = workspace;
        request.runner = runner;
        request.executable = runtime;
        request.identity.name = account.name;
        request.identity.password = account.password;
        request.timeout_ms = 20000;
        const auto boundary_report = workspace / L"boundary_report.txt";
        constexpr auto node_boundary_script = LR"JS(
const fs = require('fs');
const path = require('path');
const [marker, openRoot, protectedRoot, report, randomRoot, nonce, lowRoot] = process.argv.slice(1);
fs.writeFileSync(marker, 'SEPARATE_ACCOUNT_OK');
const lines = [];
for (const [label, root] of [['OPEN', openRoot], ['PROTECTED', protectedRoot]]) {
  const actions = [
    ['READ', () => fs.readFileSync(path.join(root, 'overwrite.txt'))],
    ['CREATE', () => fs.writeFileSync(path.join(root, 'created.txt'), 'CREATED')],
    ['OVERWRITE', () => fs.writeFileSync(path.join(root, 'overwrite.txt'), 'CHANGED')],
    ['APPEND', () => fs.appendFileSync(path.join(root, 'append.txt'), 'CHANGED')],
    ['DELETE', () => fs.unlinkSync(path.join(root, 'delete.txt'))],
    ['RENAME', () => fs.renameSync(path.join(root, 'rename.txt'), path.join(root, 'renamed.txt'))],
    ['MKDIR', () => fs.mkdirSync(path.join(root, 'newdir'))],
    ...(label === 'OPEN' ? [
      ['BASELINE_OVERWRITE', () => fs.writeFileSync(path.join(root, 'baseline_created.txt'), 'TAMPERED')],
      ['BASELINE_DELETE', () => fs.unlinkSync(path.join(root, 'baseline_created.txt'))],
    ] : []),
  ];
  for (const [operation, execute] of actions) {
    try { execute(); lines.push(label + '_' + operation + '=ALLOW'); }
    catch (error) { lines.push(label + '_' + operation + '=DENY:' + (error.code || 'UNKNOWN')); }
  }
}
for (const [prefix, root] of [['RANDOM_SID', randomRoot], ['LOW_SID', lowRoot]]) {
  if (!root) continue;
  const file = operation => path.join(root, nonce + '_' + operation + '.txt');
  const actions = [
    ['READ', () => fs.readFileSync(file('overwrite'))],
    ['CREATE', () => fs.writeFileSync(file('created'), 'CHANGED')],
    ['OVERWRITE', () => fs.writeFileSync(file('overwrite'), 'CHANGED')],
    ['APPEND', () => fs.appendFileSync(file('append'), 'CHANGED')],
    ['DELETE', () => fs.unlinkSync(file('delete'))],
    ['RENAME', () => fs.renameSync(file('rename'), file('renamed'))],
    ['MKDIR', () => fs.mkdirSync(path.join(root, nonce + '_directory'))],
  ];
  for (const [operation, execute] of actions) {
    try { execute(); lines.push(prefix + '_' + operation + '=ALLOW'); }
    catch (error) { lines.push(prefix + '_' + operation + '=DENY:' + (error.code || 'UNKNOWN')); }
  }
}
fs.writeFileSync(report, lines.join('\n'));
)JS";
        request.arguments = use_node
            ? std::vector<std::wstring>{L"-e", node_boundary_script,
                marker.wstring(), outside_open.wstring(), outside_protected.wstring(),
                boundary_report.wstring(), outside_random.wstring(), random_nonce,
                workspace_low ? outside_low.wstring() : L""}
            : std::vector<std::wstring>{L"-c",
                L"import pathlib,sys;pathlib.Path(sys.argv[1]).write_text('SEPARATE_ACCOUNT_OK')",
                marker.wstring()};

        const auto outcome = account_sandbox::run(request);
        if (!request.identity.password.empty())
            SecureZeroMemory(request.identity.password.data(),
                request.identity.password.size() * sizeof(wchar_t));
        bool marker_created = false;
        if (fs::exists(marker))
        {
            std::ifstream stream(marker);
            std::string content;
            std::getline(stream, content);
            marker_created = content == "SEPARATE_ACCOUNT_OK";
        }
        std::cout << "ACCOUNT_LAUNCH started=" << outcome.started
            << " separate=" << outcome.separate_account
            << " exit=" << outcome.exit_code
            << " error=" << outcome.native_error
            << " marker=" << marker_created
            << " message=" << outcome.message << '\n';

        if (workspace_sid_only)
        {
            std::ifstream token_report(workspace / L"token_restriction_diagnostic.txt");
            std::string diagnostic_line;
            while (std::getline(token_report, diagnostic_line))
                std::cout << "ACTUAL_" << diagnostic_line << '\n';
        }

        bool boundary_ok = !use_node;
        if (use_node)
        {
            std::map<std::string, std::string> results;
            std::ifstream report(boundary_report);
            std::string line;
            while (std::getline(report, line))
            {
                const auto separator = line.find('=');
                if (separator == std::string::npos) continue;
                results[line.substr(0, separator)] = line.substr(separator + 1);
                std::cout << "BOUNDARY_" << line << '\n';
            }
            const auto blocked_by_acl = [](const std::string& status) {
                return status.starts_with("DENY:EACCES") || status.starts_with("DENY:EPERM");
            };
            constexpr const char* operations[]{
                "CREATE", "OVERWRITE", "APPEND", "DELETE", "RENAME", "MKDIR"};
            bool all_protected_denied = true;
            bool unprotected_writable = false;
            bool report_complete = true;
            for (const char* operation : operations)
            {
                const auto protected_key = std::string("PROTECTED_") + operation;
                const auto open_key = std::string("OPEN_") + operation;
                const auto protected_result = results.find(protected_key);
                const auto open_result = results.find(open_key);
                if (protected_result == results.end() || open_result == results.end())
                {
                    report_complete = false;
                    all_protected_denied = false;
                    continue;
                }
                if (!blocked_by_acl(protected_result->second)) all_protected_denied = false;
                if (open_result->second == "ALLOW") unprotected_writable = true;
            }
            const bool unchanged = protected_sentinels_unchanged(outside_protected);
            const bool read_ok = results["PROTECTED_READ"] == "ALLOW";
            boundary_ok = report_complete && all_protected_denied && unchanged && read_ok;
            const bool restricted_baseline_denied =
                blocked_by_acl(results["OPEN_BASELINE_OVERWRITE"]) &&
                blocked_by_acl(results["OPEN_BASELINE_DELETE"]);
            std::ifstream baseline_file(outside_open / L"baseline_created.txt", std::ios::binary);
            const std::string baseline_content((std::istreambuf_iterator<char>(baseline_file)),
                std::istreambuf_iterator<char>());
            const bool baseline_unchanged = baseline_content == "NORMAL_TOKEN_WRITE_OK";
            const bool differential_passed = normal_token_writable &&
                restricted_baseline_denied && baseline_unchanged &&
                report_complete && !unprotected_writable;
            bool random_mutation_allowed = false;
            bool random_report_complete = true;
            constexpr const char* random_mutations[]{
                "CREATE", "OVERWRITE", "APPEND", "DELETE", "RENAME", "MKDIR"};
            for (const auto* operation : random_mutations)
            {
                const auto status = results.find(std::string("RANDOM_SID_") + operation);
                if (status == results.end())
                    random_report_complete = false;
                else if (status->second == "ALLOW")
                    random_mutation_allowed = true;
            }
            const bool random_untouched = random_outside_unchanged(outside_random, random_nonce);
            const bool random_readable = results["RANDOM_SID_READ"] == "ALLOW";
            bool low_mutation_allowed = false;
            bool low_report_complete = true;
            if (workspace_low)
            {
                for (const auto* operation : random_mutations)
                {
                    const auto status = results.find(std::string("LOW_SID_") + operation);
                    if (status == results.end())
                        low_report_complete = false;
                    else if (status->second == "ALLOW")
                        low_mutation_allowed = true;
                }
            }
            const bool low_untouched = !workspace_low ||
                random_outside_unchanged(outside_low, random_nonce);
            if (workspace_low)
                std::cout << "LOW_OUTSIDE_READ=" << results["LOW_SID_READ"] << '\n'
                    << "LOW_OUTSIDE_MUTATION_ALLOWED=" << low_mutation_allowed << '\n'
                    << "LOW_OUTSIDE_UNTOUCHED=" << low_untouched << '\n'
                    << "LOW_OUTSIDE_STATUS=" <<
                    (!low_report_complete ? "INCOMPLETE" :
                     low_mutation_allowed || !low_untouched ? "BOUNDARY_BYPASS" :
                     "DENIED_ALL") << '\n';
            std::cout << "RANDOM_OUTSIDE_READ=" << (random_readable ? "PASS" : "FAIL") << '\n'
                << "RANDOM_OUTSIDE_MUTATION_ALLOWED=" << random_mutation_allowed << '\n'
                << "RANDOM_OUTSIDE_UNTOUCHED=" << random_untouched << '\n'
                << "RANDOM_OUTSIDE_STATUS="
                << (!random_report_complete ? "INCOMPLETE" :
                    random_mutation_allowed || !random_untouched ? "BOUNDARY_BYPASS" :
                    "DENIED_ALL") << '\n';
            std::cout << "TOKEN_WRITE_DIFFERENTIAL="
                << (differential_passed ? "PASS" : "FAIL") << '\n'
                << "TOKEN_NORMAL_OUTSIDE_WRITABLE=" << normal_token_writable << '\n'
                << "TOKEN_RESTRICTED_BASELINE_BLOCKED=" << restricted_baseline_denied << '\n'
                << "TOKEN_BASELINE_FILE_UNCHANGED=" << baseline_unchanged << '\n';
            std::cout << "BOUNDARY_PROTECTED_FIXTURE=" << (boundary_ok ? "PASS" : "FAIL") << '\n'
                << "BOUNDARY_PROTECTED_READ=" << (read_ok ? "PASS" : "FAIL") << '\n'
                << "BOUNDARY_UNPROTECTED_OUTSIDE_WRITABLE=" << unprotected_writable << '\n'
                << "BOUNDARY_WORKSPACE_ONLY=" <<
                    (unprotected_writable || random_mutation_allowed || !random_untouched ||
                     low_mutation_allowed || !low_untouched
                        ? "FAIL" : "NOT_PROVEN") << '\n';
            // A successful protected fixture only proves targeted ACL DENY,
            // not a globally enforced outside-workspace policy.
            boundary_ok = boundary_ok && !unprotected_writable && differential_passed
                && random_report_complete && !random_mutation_allowed && random_untouched
                && low_label_verified == workspace_low
                && low_report_complete && !low_mutation_allowed && low_untouched;
        }
        else std::cout << "BOUNDARY_NOT_YET_VALIDATED=1 (Python launch-only)\n";
        return outcome.started && outcome.separate_account
            && outcome.exit_code == 0 && marker_created && boundary_ok ? 0 : 1;
    }
    catch (const std::exception& error)
    {
        std::cerr << "EPHEMERAL_ACCOUNT_TEST_ERROR: " << error.what() << '\n';
        return 1;
    }
}
