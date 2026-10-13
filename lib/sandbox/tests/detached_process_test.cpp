#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <sandbox>

#include <Windows.h>

#include <chrono>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>
#include <thread>

namespace
{
    int fail(const char* message)
    {
        std::cerr << message << '\n';
        return 1;
    }

    int launcher(const std::filesystem::path& runtime, const std::filesystem::path& workspace,
        const std::filesystem::path& marker)
    {
        auto runtime_access = sandbox::registry(
            {runtime.parent_path(), sandbox::filesystem_access::read_only},
            sandbox::registry_mode::reconcile);
        auto workspace_access = sandbox::registry(
            {workspace, sandbox::filesystem_access::read_write},
            sandbox::registry_mode::reconcile);
        if (!runtime_access.registered || !workspace_access.registered)
            return fail("detached permissions could not be registered");
        sandbox::detached_process_request request;
        request.executable = runtime;
        request.arguments = {"--detached-child", marker.string()};
        request.working_directory = workspace;
        request.runtime_config = {runtime.parent_path(), sandbox::filesystem_access::read_only};
        request.config = {workspace, sandbox::filesystem_access::read_write};
        if (request.runtime_config.use(runtime_access).error || request.config.use(workspace_access).error)
            return fail("detached permissions could not be bound");
        auto started = sandbox::launch_detached(request);
        if (started.error)
        {
            std::cerr << nlohmann::json(*started.error).dump(2) << '\n';
            return 1;
        }
        if (!started.value || started.value->process_id == 0)
            return fail("detached launch reported an invalid process id");

        // Guard against accidental use from the supervised Agent Session's
        // Job Object. Even without an explicit Job assignment, a descendant
        // would inherit that Job and die when its last handle is closed.
        HANDLE enclosing_job = CreateJobObjectW(nullptr, nullptr);
        if (!enclosing_job) return fail("could not create test-only Job Object");
        const BOOL assigned = AssignProcessToJobObject(enclosing_job, GetCurrentProcess());
        if (!assigned)
        {
            CloseHandle(enclosing_job);
            return fail("could not assign launcher to test-only Job Object");
        }
        auto blocked = sandbox::launch_detached(request);
        CloseHandle(enclosing_job);
        if (!blocked.error || blocked.value)
            return fail("detached launch did not reject a Job without breakaway permission");
        return 0;
    }

    int child(const std::filesystem::path& marker)
    {
        std::this_thread::sleep_for(std::chrono::milliseconds(1700));
        HANDLE token = nullptr;
        if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return 7;
        DWORD is_appcontainer = 0;
        DWORD bytes = 0;
        const BOOL query_ok = GetTokenInformation(token, TokenIsAppContainer,
            &is_appcontainer, sizeof(is_appcontainer), &bytes);
        CloseHandle(token);
        if (!query_ok || is_appcontainer != 1) return 8;
        std::ofstream output(marker);
        output << "sandbox-child-survived-launcher";
        output.flush();
        return output ? 0 : 9;
    }
}

int wmain(int argc, wchar_t** argv)
{
    if (argc == 3 && std::wstring_view(argv[1]) == L"--detached-child")
        return child(argv[2]);
    if (argc == 5 && std::wstring_view(argv[1]) == L"--detached-launcher")
        return launcher(argv[2], argv[3], argv[4]);
    if (argc != 1) return fail("invalid arguments");

    wchar_t self[MAX_PATH]{};
    if (!GetModuleFileNameW(nullptr, self, MAX_PATH)) return fail("GetModuleFileNameW failed");
    const auto root = std::filesystem::temp_directory_path() / "hh-sandbox-detached-test";
    const auto runtime = root / "runtime" / "detached_test.exe";
    const auto workspace = root / "workspace";
    const auto marker = workspace / "survived.txt";
    std::error_code fs_error;
    std::filesystem::remove_all(root, fs_error);
    std::filesystem::create_directories(runtime.parent_path());
    std::filesystem::create_directories(workspace);
    std::filesystem::copy_file(self, runtime);

    // Public boundary rejects malformed inputs before OS creation.
    sandbox::detached_process_request invalid;
    invalid.executable = runtime;
    invalid.working_directory = workspace;
    invalid.network = static_cast<sandbox::network_access>(200);
    auto rejected = sandbox::launch_detached(invalid);
    if (!rejected.error || rejected.error->type != "invalid_argument")
        return fail("invalid detached network policy was accepted");
    invalid.network = sandbox::network_access::none;
    invalid.arguments = {std::string("bad\0argument", 12)};
    rejected = sandbox::launch_detached(invalid);
    if (!rejected.error || rejected.error->type != "invalid_argument")
        return fail("detached argument with NUL was accepted");

    // Launch the launcher in a second native process: exiting its PID must
    // not kill the sandboxed child, which writes the marker after it exits.
    std::wstring command = L"\"" + std::wstring(self) + L"\" --detached-launcher \""
        + runtime.wstring() + L"\" \"" + workspace.wstring() + L"\" \""
        + marker.wstring() + L"\"";
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    PROCESS_INFORMATION info{};
    if (!CreateProcessW(self, command.data(), nullptr, nullptr, FALSE,
        CREATE_NO_WINDOW, nullptr, nullptr, &startup, &info))
        return fail("CreateProcessW launcher failed");
    CloseHandle(info.hThread);
    if (WaitForSingleObject(info.hProcess, 15000) != WAIT_OBJECT_0)
    {
        TerminateProcess(info.hProcess, 1);
        CloseHandle(info.hProcess);
        return fail("detached launcher did not exit");
    }
    DWORD code = 1;
    GetExitCodeProcess(info.hProcess, &code);
    CloseHandle(info.hProcess);
    if (code != 0) return fail("detached launcher returned error");
    if (std::filesystem::exists(marker)) return fail("child finished before launcher exited");

    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(8);
    while (!std::filesystem::exists(marker) && std::chrono::steady_clock::now() < deadline)
        std::this_thread::sleep_for(std::chrono::milliseconds(40));
    if (!std::filesystem::exists(marker)) return fail("sandboxed child did not survive launcher exit");
    std::ifstream input(marker);
    std::string value;
    std::getline(input, value);
    if (value != "sandbox-child-survived-launcher")
        return fail("sandboxed child content was incorrect");
    std::filesystem::remove_all(root, fs_error);
    std::cout << "sandbox detached child survived launcher exit (AppContainer token verified)\n";
    return 0;
}
