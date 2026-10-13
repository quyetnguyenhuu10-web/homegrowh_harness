#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include <conio.h>
#include <account_sandbox>

#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>

namespace
{
    namespace fs = std::filesystem;

    struct fixture
    {
        fs::path root;
        fs::path expected_parent;
        bool created = false;
        ~fixture()
        {
            if (created && root.parent_path() == expected_parent
                && root.filename().wstring().starts_with(L"hh_account_separate_fixture_"))
            {
                std::error_code ignored;
                fs::remove_all(root, ignored);
            }
        }
    };

    struct secret
    {
        std::wstring value;
        ~secret() { if (!value.empty()) SecureZeroMemory(value.data(), value.size() * sizeof(wchar_t)); }
    };

    secret read_console_password()
    {
        DWORD mode = 0;
        HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
        if (input == INVALID_HANDLE_VALUE || !GetConsoleMode(input, &mode))
            throw std::runtime_error("Requires an interactive console (never enter passwords as CLI arguments)");
        std::wcout << L"Sandbox account password (hidden): " << std::flush;
        secret password;
        while (true)
        {
            const wint_t c = _getwch();
            if (c == L'\r' || c == L'\n') break;
            if (c == L'\b')
            {
                if (!password.value.empty()) password.value.pop_back();
                continue;
            }
            if (c == 0 || c == 0xE0)
            {
                (void)_getwch();
                continue;
            }
            if (c >= 32 && password.value.size() < 1024)
                password.value.push_back(static_cast<wchar_t>(c));
        }
        std::wcout << L'\n';
        if (password.value.empty()) throw std::runtime_error("Empty password is not allowed");
        return password;
    }
}

int wmain(int argc, wchar_t** argv)
{
    // Do not accept passwords through argv, environment variables or files.
    if (argc != 4)
    {
        std::wcerr << L"Usage: account_sandbox_separate_account_test.exe <runner.exe> <python.exe> <local-account-name>\n";
        return 2;
    }
    try
    {
        const auto runner = fs::weakly_canonical(argv[1]);
        const auto python = fs::weakly_canonical(argv[2]);
        if (!fs::is_regular_file(runner) || !fs::is_regular_file(python))
            throw std::runtime_error("Runner and Python executables must exist");
        // Put the fixture below the runner build directory: the host's
        // private TEMP may be inaccessible to the sandbox account even
        // with the correct ACL on the workspace child.
        wchar_t self_path[32768]{};
        const DWORD length = GetModuleFileNameW(nullptr, self_path, 32768);
        if (!length || length == 32768) throw std::runtime_error("GetModuleFileNameW failed");
        const auto fixture_parent = fs::weakly_canonical(fs::path(self_path).parent_path());
        fixture data{fixture_parent /
            (L"hh_account_separate_fixture_" + std::to_wstring(GetCurrentProcessId())
                + L"_" + std::to_wstring(GetTickCount64())), fixture_parent};
        data.created = fs::create_directory(data.root);
        if (!data.created) throw std::runtime_error("Fixture path already exists");
        const auto workspace = data.root / L"workspace";
        fs::create_directory(workspace);
        const auto marker = workspace / L"python_created.txt";

        auto password = read_console_password();
        account_sandbox::request request;
        request.workspace = workspace;
        request.runner = runner;
        request.executable = python;
        request.identity.name = argv[3];
        request.identity.password = password.value;
        request.arguments = {L"-c", L"import pathlib,sys;pathlib.Path(sys.argv[1]).write_text('SANDBOX_OK')", marker.wstring()};

        const auto outcome = account_sandbox::run(request);
        if (!request.identity.password.empty())
            SecureZeroMemory(request.identity.password.data(),
                request.identity.password.size() * sizeof(wchar_t));
        bool marker_ok = false;
        if (fs::exists(marker))
        {
            std::ifstream stream(marker);
            std::string content;
            std::getline(stream, content);
            marker_ok = content == "SANDBOX_OK";
        }
        std::cout << "ACCOUNT_RUN started=" << outcome.started
            << " separate=" << outcome.separate_account
            << " exit=" << outcome.exit_code << " native_error=" << outcome.native_error
            << " marker=" << marker_ok << " message=" << outcome.message << '\n';
        // This proves launch/fixture write only, never security isolation.
        std::cout << "SECURITY_BOUNDARY=NOT_PROVEN (no outside mutation attempted)\n";
        return outcome.started && outcome.separate_account && outcome.exit_code == 0 && marker_ok ? 0 : 1;
    }
    catch (const std::exception& error)
    {
        std::cerr << "SEPARATE_ACCOUNT_TEST_FAIL: " << error.what() << '\n';
        return 1;
    }
}
