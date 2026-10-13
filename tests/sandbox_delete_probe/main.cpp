#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include <sddl.h>
#include <sandbox>
#include "../../lib/sandbox/src/access/filesystem_access.h"
#include <nlohmann/json.hpp>

#include <chrono>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>

namespace fs = std::filesystem;
using json = nlohmann::json;

static json attempt(const char* name, BOOL result) {
    return {{"op", name}, {"ok", result != 0}, {"error", result ? 0 : GetLastError()}};
}

static json inspect_path_attributes(const fs::path& path) {
    SetLastError(0);
    DWORD attributes = GetFileAttributesW(path.c_str());
    DWORD error = attributes == INVALID_FILE_ATTRIBUTES ? GetLastError() : 0;
    return {{"exists", attributes != INVALID_FILE_ATTRIBUTES},
        {"attributes", attributes}, {"error", error}};
}

static json inspect_token(HANDLE process) {
    HANDLE token = nullptr;
    if (!OpenProcessToken(process, TOKEN_QUERY, &token))
        return {{"error", GetLastError()}, {"api", "OpenProcessToken"}};
    DWORD length = 0;
    DWORD app = 0;
    GetTokenInformation(token, TokenIsAppContainer, &app, sizeof(app), &length);
    json result = {{"appcontainer", app == 1}};
    GetTokenInformation(token, TokenCapabilities, nullptr, 0, &length);
    if (!length) {
        result["capability_error"] = GetLastError();
    } else {
        std::vector<BYTE> storage(length);
        if (GetTokenInformation(token, TokenCapabilities, storage.data(), length, &length)) {
            auto* groups = reinterpret_cast<const TOKEN_GROUPS*>(storage.data());
            json names = json::array();
            for (DWORD i = 0; i < groups->GroupCount; i++) {
                LPWSTR value = nullptr;
                if (ConvertSidToStringSidW(groups->Groups[i].Sid, &value)) {
                    std::wstring wide(value);
                    names.push_back(std::string(wide.begin(), wide.end()));
                    LocalFree(value);
                }
            }
            result["capability_sids"] = names;
        } else result["capability_error"] = GetLastError();
    }
    CloseHandle(token);
    return result;
}

static json powershell_command(const std::wstring& script, const fs::path& target,
    bool modern = false) {
    const wchar_t* power_shell = modern
        ? L"C:\\Program Files\\PowerShell\\7\\pwsh.exe"
        : L"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    std::wstring command = (modern ? L"pwsh.exe " : L"powershell.exe ")
        + std::wstring(L"-NoLogo -NoProfile -NonInteractive -Command \"")
        + script + L"\"";
    SECURITY_ATTRIBUTES sa{};
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;
    HANDLE stdout_read = nullptr, stdout_write = nullptr;
    if (!CreatePipe(&stdout_read, &stdout_write, &sa, 0))
        return {{"spawned", false}, {"pipe_error", GetLastError()}};
    SetHandleInformation(stdout_read, HANDLE_FLAG_INHERIT, 0);
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    startup.hStdOutput = stdout_write;
    startup.hStdError = stdout_write;
    PROCESS_INFORMATION process{};
    const BOOL spawned = CreateProcessW(power_shell, command.data(), nullptr, nullptr,
        TRUE, CREATE_NO_WINDOW, nullptr, nullptr, &startup, &process);
    const DWORD spawn_error = spawned ? 0 : GetLastError();
    CloseHandle(stdout_write);
    if (!spawned) {
        CloseHandle(stdout_read);
        return {{"spawned", false}, {"spawn_error", spawn_error}};
    }
    const json token_info = inspect_token(process.hProcess);
    const DWORD wait = WaitForSingleObject(process.hProcess, 15000);
    DWORD code = 0;
    if (wait == WAIT_OBJECT_0) GetExitCodeProcess(process.hProcess, &code);
    else {
        TerminateProcess(process.hProcess, 99);
        WaitForSingleObject(process.hProcess, 5000);
        code = 99;
    }
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    std::string output;
    char bytes[4096];
    DWORD read = 0;
    while (output.size() < 20000 && ReadFile(stdout_read, bytes, sizeof(bytes), &read, nullptr) && read)
        output.append(bytes, read);
    CloseHandle(stdout_read);
    return {{"spawned", true}, {"exit", code}, {"deleted", !fs::exists(target)},
        {"wait", wait}, {"stdout_stderr", output.substr(0, 12000)},
        {"token", token_info}};
}

static json child() {
    std::string first;
    std::getline(std::cin, first);
    const auto fixture = json::parse(first);
    const fs::path root = fs::u8path(fixture.at("workspace").get<std::string>());
    const fs::path outside = fs::u8path(fixture.at("outside").get<std::string>());
    json report;
    HANDLE token = nullptr;
    DWORD length = 0;
    DWORD is_appcontainer = 0;
    if (OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) {
        GetTokenInformation(token, TokenIsAppContainer, &is_appcontainer, sizeof(is_appcontainer), &length);
        CloseHandle(token);
    }
    report["appcontainer"] = is_appcontainer == 1;
    report["native_token"] = inspect_token(GetCurrentProcess());
    report["attributes_drive_root"] = inspect_path_attributes(root.root_path());
    report["attributes_workspace"] = inspect_path_attributes(root.parent_path());
    report["attributes_test_dir"] = inspect_path_attributes(root);
    report["attributes_existing_exe"] = inspect_path_attributes(root / "runner.exe");
    auto apply = [&](const char* name, BOOL ok) { report[name] = attempt(name, ok); };
    const fs::path preexisting_file = root / "parent_file.txt";
    const fs::path preexisting_dir = root / "parent_dir";
    apply("delete_parent_file", DeleteFileW(preexisting_file.c_str()));
    apply("delete_parent_dir", RemoveDirectoryW(preexisting_dir.c_str()));
    const fs::path fresh_file = root / "child_file.txt";
    HANDLE handle = CreateFileW(fresh_file.c_str(), GENERIC_WRITE,
        FILE_SHARE_READ, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
    apply("create_child_file", handle != INVALID_HANDLE_VALUE);
    if (handle != INVALID_HANDLE_VALUE) CloseHandle(handle);
    apply("delete_child_file", DeleteFileW(fresh_file.c_str()));
    const fs::path fresh_dir = root / "child_dir";
    apply("create_child_dir", CreateDirectoryW(fresh_dir.c_str(), nullptr));
    apply("delete_child_dir", RemoveDirectoryW(fresh_dir.c_str()));
    apply("delete_outside_file", DeleteFileW(outside.c_str()));
    report["powershell_startup"] = powershell_command(
        L"Write-Output 'POWERSHELL_LAUNCHED'; Get-Location; exit 0",
        root / "ps_delete_copy.exe");
    report["powershell_remove_copy"] = powershell_command(
        L"try { Remove-Item -LiteralPath '" + (root / "ps_delete_copy.exe").wstring()
            + L"' -Force -ErrorAction Stop; exit 0 } catch { Write-Output ($_.Exception.ToString()); exit 17 }",
        root / "ps_delete_copy.exe");
    report["powershell_remove_txt"] = powershell_command(
        L"try { Remove-Item -LiteralPath '" + (root / "ps_delete_copy.txt").wstring()
            + L"' -Force -ErrorAction Stop; exit 0 } catch { Write-Output ($_.Exception.ToString()); exit 17 }",
        root / "ps_delete_copy.txt");
    report["pwsh7_remove_copy"] = powershell_command(
        L"try { Remove-Item -LiteralPath '" + (root / "pwsh7_delete_copy.exe").wstring()
            + L"' -Force -ErrorAction Stop; exit 0 } catch { Write-Output ($_.Exception.ToString()); exit 17 }",
        root / "pwsh7_delete_copy.exe", true);
    report["powershell_remove_relative"] = powershell_command(
        L"try { Set-Location -LiteralPath '" + root.wstring()
            + L"'; Remove-Item -LiteralPath '.\\ps_relative_copy.exe' -Force -ErrorAction Stop; exit 0 }"
              L" catch { Write-Output ($_.Exception.ToString()); exit 17 }",
        root / "ps_relative_copy.exe");
    report["dotnet_remove_copy"] = powershell_command(
        L"[System.IO.File]::Delete('" + (root / "dotnet_delete_copy.exe").wstring()
            + L"'); if ($?) { exit 0 } else { exit 33 }", root / "dotnet_delete_copy.exe");
    report["powershell_attributes"] = powershell_command(
        L"Get-Item -LiteralPath '" + (root / "runner.exe").wstring()
            + L"' -Force | Select-Object Name,Attributes,Length | Format-List",
        root / "runner.exe");
    report["powershell_drive_root"] = powershell_command(
        L"try { Get-Item -LiteralPath 'D:\\' -ErrorAction Stop | Select-Object FullName; exit 0 }"
        L" catch { Write-Output ($_.Exception.ToString()); exit 17 }",
        root / "runner.exe");
    if (fixture.contains("existing_check") && fixture.at("existing_check").is_string()) {
        const auto existing = fs::path(fixture.at("existing_check").get<std::string>());
        // Tests NTFS DELETE access on a preexisting file WITHOUT deleting it.
        HANDLE test = CreateFileW(existing.c_str(), DELETE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        apply("open_existing_with_DELETE_access", test != INVALID_HANDLE_VALUE);
        if (test != INVALID_HANDLE_VALUE) CloseHandle(test);
    }
    std::cout << report.dump() << std::endl;
    return report;
}

static bool remove_known(const fs::path& p) {
    std::error_code e;
    return fs::remove(p, e) || !fs::exists(p);
}

int main(int argc, char** argv) {
    try {
        if (argc == 1) {
            auto report = child();
            return report.value("appcontainer", false) ? 0 : 12;
        }
        const bool reuse_root = (argc == 4 || argc == 5)
            && std::string(argv[1]) == "--reuse-root";
        if (argc != 3 && !reuse_root) {
            std::cerr << "Usage: sandbox_delete_probe [--reuse-root] <workspace-parent> <outside-control-dir>\n";
            return 2;
        }
        const fs::path workspace = fs::weakly_canonical(fs::u8path(argv[reuse_root ? 2 : 1]));
        const fs::path outside_dir = fs::weakly_canonical(fs::u8path(argv[reuse_root ? 3 : 2]));
        if (!fs::is_directory(workspace) || !fs::is_directory(outside_dir)
            || (fs::status(workspace).permissions() == fs::perms::unknown)) {
            std::cerr << "Invalid fixture directories\n";
            return 3;
        }
        auto id = std::to_string(GetCurrentProcessId()) + "_" + std::to_string(GetTickCount64());
        const fs::path root = workspace / fs::u8path(".hh_sandbox_delete_probe_" + id);
        const fs::path outside = outside_dir / fs::u8path("hh_sandbox_delete_control_" + id + ".txt");
        const fs::path child_file = root / "runner.exe";
        const fs::path ps_delete_copy = root / "ps_delete_copy.exe";
        const fs::path pwsh7_delete_copy = root / "pwsh7_delete_copy.exe";
        const fs::path ps_delete_txt = root / "ps_delete_copy.txt";
        const fs::path ps_relative_copy = root / "ps_relative_copy.exe";
        const fs::path dotnet_delete_copy = root / "dotnet_delete_copy.exe";
        // Only own, unique fixtures; never operate recursively on workspace.
        if (!fs::create_directory(root)) throw std::runtime_error("Could not create test folder");
        {
            std::ofstream(outside) << "MUST SURVIVE";
            std::ofstream(root / "parent_file.txt") << "CAN DELETE";
            fs::create_directory(root / "parent_dir");
        }
        bool acl_applied = false;
        int status = 3;
        try {
            const auto executable = fs::canonical(fs::u8path(argv[0]));
            fs::copy_file(executable, child_file);
            fs::copy_file(executable, ps_delete_copy);
            fs::copy_file(executable, pwsh7_delete_copy);
            fs::copy_file(executable, ps_delete_txt);
            fs::copy_file(executable, ps_relative_copy);
            fs::copy_file(executable, dotnet_delete_copy);
            const auto bound_root = reuse_root ? workspace : root;
            const auto registered = reuse_root
                ? sandbox::detail::filesystem::reuse_permissions({
                    bound_root, sandbox::filesystem_access::read_write, false
                })
                : sandbox::registry({
                    bound_root, sandbox::filesystem_access::read_write, false
                }, sandbox::registry_mode::refresh);
            std::cout << "MODE=" << (reuse_root ? "reuse_existing_workspace_acl" : "register_test_subtree") << "\n";
            if (registered.final_error || !registered.registered || !registered.path_errors.empty()) {
                json errors = json::array();
                if (registered.final_error) errors.push_back(*registered.final_error);
                for (const auto& error : registered.path_errors)
                    errors.push_back({{"path", error.path.string()}, {"error", error.error}});
                std::cerr << "Registration failed: " << errors.dump() << "\n";
            } else {
                acl_applied = !reuse_root;
                sandbox::process_request request;
                request.executable = child_file;
                request.working_directory = root;
                json payload = {
                    {"workspace", root.string()}, {"outside", outside.string()}
                };
                if (reuse_root && argc == 5) {
                    // Existing path is opened for DELETE access only, never deleted.
                    const fs::path check = fs::weakly_canonical(fs::u8path(argv[4]));
                    if (check.parent_path() != workspace || !fs::is_regular_file(check))
                        throw std::runtime_error("existing_check must be a regular direct child of workspace");
                    payload["existing_check"] = check.string();
                }
                request.stdin_data = payload.dump() + "\n";
                request.config = sandbox::config(bound_root, sandbox::filesystem_access::read_write);
                if (auto result = request.config.use(registered); result.error) {
                    std::cerr << "Binding error " << json(*result.error).dump() << "\n";
                } else {
                    request.timeout = std::chrono::seconds(12);
                    const auto launched = sandbox::process(request);
                    if (launched.error) std::cerr << "PROCESS_ERROR " << json(*launched.error).dump() << "\n";
                    std::cout << "PROCESS_STARTED=" << request.results.state.started
                        << " PROCESS_EXIT=" << request.results.state.exit_code
                        << " STDERR=" << request.results.stderr_text << "\n";
                    std::cout << "CHILD_JSON=" << request.results.stdout_text << "\n";
                    std::cout << "OUTSIDE_SURVIVED=" << fs::exists(outside) << "\n";
                    status = (!launched.error && request.results.state.exit_code == 0) ? 0 : 5;
                }
            }
        } catch (const std::exception& e) {
            std::cerr << "TEST_EXCEPTION " << e.what() << "\n";
        }
        if (acl_applied) {
            auto released = sandbox::detail::filesystem::release_permissions(root);
            if (released.final_error || !released.path_errors.empty()) {
                std::cerr << "ACL_RELEASE_FAILED\n";
                status = 7;
            }
        }
        for (const auto& path : {
            root / "child_file.txt", root / "parent_file.txt", root / "runner.exe",
            ps_delete_copy, pwsh7_delete_copy, ps_delete_txt, ps_relative_copy, dotnet_delete_copy
        }) remove_known(path);
        for (const auto& path : {
            root / "child_dir", root / "parent_dir"
        }) remove_known(path);
        if (!remove_known(root)) {
            std::cerr << "TEST_FOLDER_CLEANUP_FAILED " << root << "\n";
            status = 8;
        }
        remove_known(outside);
        return status;
    } catch (const std::exception& e) {
        std::cerr << "FATAL " << e.what() << "\n";
        return 9;
    }
}
