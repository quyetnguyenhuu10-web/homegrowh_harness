#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include <account_sandbox>

#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>

int wmain()
{
    namespace fs = std::filesystem;
    const auto parent = fs::temp_directory_path();
    const auto fixture = parent / (L"hh_runner_diag_" +
        std::to_wstring(GetCurrentProcessId()) + L"_" +
        std::to_wstring(GetTickCount64()));
    if (!fs::create_directory(fixture)) return 2;
    struct cleanup_guard
    {
        fs::path root;
        ~cleanup_guard()
        {
            if (root.parent_path() == fs::temp_directory_path() &&
                root.filename().wstring().starts_with(L"hh_runner_diag_"))
            {
                std::error_code ignored;
                fs::remove_all(root, ignored);
            }
        }
    } cleanup{fixture};
    try
    {
        // Exercise the actual worker catch path without account creation or
        // side effects: invalid SID must produce the explicit error stage.
        std::wstring worker = L"--worker";
        std::wstring invalid_sid = L"not_a_windows_sid";
        std::wstring other_identity = L"some_other_identity";
        std::wstring workspace = fixture.wstring();
        std::wstring executable = L"none";
        std::wstring timeout = L"1";
        std::wstring desktop = L"not_opened_for_invalid_sid";
        std::wstring arg_switch = L"--args-file";
        std::wstring arg_path = (fixture / L".hh_runner_argv_diagnostic.bin").wstring();
        wchar_t program[] = L"account_sandbox_runner.exe";
        wchar_t* argv[] = {program, worker.data(), invalid_sid.data(),
            other_identity.data(), workspace.data(), executable.data(),
            timeout.data(), desktop.data(), arg_switch.data(), arg_path.data()};
        const int exit_code = account_sandbox::worker_main(10, argv);
        if (exit_code != 120) throw std::runtime_error("Worker did not fail as expected");

        std::ifstream report(fixture / L"account_sandbox_runner_diagnostic.txt");
        const std::string content((std::istreambuf_iterator<char>(report)),
            std::istreambuf_iterator<char>());
        if (content.find("stage=parse_restricting_sid") == std::string::npos ||
            content.find("message=ConvertStringSidToSidW") == std::string::npos ||
            content.find("win32=") == std::string::npos)
            throw std::runtime_error("Diagnostic did not preserve stage and Win32 failure");
        std::cout << "RUNNER_DIAGNOSTIC=PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << "RUNNER_DIAGNOSTIC=FAIL " << error.what() << '\n';
        return 1;
    }
}
