#include "main.h"
#include "../error.h"
#include "windows/process/native_terminal_launcher_main.public.h"

#include <account_sandbox>
#include <Windows.h>

#include <filesystem>
#include <condition_variable>
#include <iostream>
#include <mutex>
#include <string>
#include <string_view>
#include <vector>

namespace
{
    std::filesystem::path self_executable()
    {
        std::wstring path(32768, L'\0');
        const auto copied = GetModuleFileNameW(nullptr, path.data(), static_cast<DWORD>(path.size()));
        if (!copied || copied >= path.size())
            throw account_sandbox::ErrorException(homegrowth::win32_error(
                "GetModuleFileNameW", GetLastError()));
        path.resize(copied);
        return std::filesystem::path(path);
    }

    void usage()
    {
        std::cout
            << "Usage:\n"
            << "  homegrowth_harness.exe -- account_sandbox info\n"
            << "  homegrowth_harness.exe -- account_sandbox run-native"
               " --workspace <absolute-path> [options] -- <command> [args...]\n"
            << "Options for run-native:\n"
            << "  --cwd <path>           Working directory (default: workspace)\n"
            << "  --read-only <path>     Explicit read/execute root; repeatable\n"
            << "  --deny-write <path>    Read-only carveout; repeatable\n"
            << "  --network <mode>       none (default) or internet_client\n"
            << "  --terminal             Run with ConPTY, using this same .exe as launcher\n"
            << "The --worker and --native-terminal routes are internal bootstrap entrypoints.\n";
    }

    int run_native(int argc, wchar_t** argv)
    {
        account_sandbox::native_request request;
        // This permits a future ConPTY invocation of the public API to use
        // the same binary as its trusted launcher instead of requiring a
        // second on-disk launcher .exe.
        request.terminal_launcher = self_executable();

        int cursor = 2;
        bool found_separator = false;
        while (cursor < argc)
        {
            const std::wstring_view key(argv[cursor++]);
            if (key == L"--")
            {
                found_separator = true;
                break;
            }
            if (key == L"--terminal")
            {
                request.terminal.emplace();
                request.timeout_ms = MAXDWORD;
                // An immediately closed PTY input pipe signals the console
                // to terminate. Keep this non-interactive CLI's input open
                // until the process exits and the pump requests stop.
                request.stdin_source.read = [](void*, std::stop_token stop) {
                    std::mutex mutex;
                    std::unique_lock lock(mutex);
                    std::condition_variable_any stopped;
                    stopped.wait(lock, stop, [] { return false; });
                    return account_sandbox::Result<std::optional<std::string>>::success(std::nullopt);
                };
                continue;
            }
            if (cursor == argc) homegrowth::invalid_argument("account_sandbox_arguments", "Option is missing its value");
            const std::wstring value(argv[cursor++]);
            if (key == L"--workspace") request.workspace = value;
            else if (key == L"--cwd") request.working_directory = value;
            else if (key == L"--read-only") request.read_only_paths.emplace_back(value);
            else if (key == L"--deny-write") request.deny_write_paths.emplace_back(value);
            else if (key == L"--network")
            {
                if (value == L"none") request.network = account_sandbox::network_access::none;
                else if (value == L"internet_client")
                    request.network = account_sandbox::network_access::internet_client;
                else homegrowth::invalid_argument("account_sandbox_arguments",
                    "Invalid network mode (expected none or internet_client)");
            }
            else homegrowth::invalid_argument("account_sandbox_arguments", "Unknown run-native option");
        }
        if (request.workspace.empty() || !request.workspace.is_absolute())
            homegrowth::invalid_argument("account_sandbox_arguments", "A valid absolute --workspace is required");
        if (!found_separator || cursor >= argc)
            homegrowth::invalid_argument("account_sandbox_arguments", "Expected '-- <command> [args...]'");
        request.executable = argv[cursor++];
        for (; cursor < argc; ++cursor) request.arguments.emplace_back(argv[cursor]);

        auto outcome = account_sandbox::run_native(request);
        if (outcome.error)
            throw account_sandbox::ErrorException(std::move(*outcome.error));
        if (!outcome.stdout_text.empty()) std::cout << outcome.stdout_text;
        if (!outcome.stderr_text.empty()) std::cerr << outcome.stderr_text;
        std::cout << "account_sandbox: child completed, exit_code=" << outcome.exit_code << '\n';
        return outcome.exit_code == 0 ? 0 : 1;
    }
}

namespace homegrowth
{
    int account_sandbox_main(int argc, wchar_t** argv)
    {
        // argv[0] is either the module name from public dispatch or the real
        // executable name from an internal account/ConPTY bootstrap.
        if (argc >= 2 && std::wstring_view(argv[1]) == L"--worker")
            return account_sandbox::worker_main(argc, argv);
        if (argc >= 2 && std::wstring_view(argv[1]) == L"--native-terminal")
            return account_sandbox::detail::native_terminal_launcher_main(argc, argv);

        if (argc == 1 || (argc == 2 && std::wstring_view(argv[1]) == L"--help"))
        {
            usage();
            return 0;
        }
        if (argc == 2 && std::wstring_view(argv[1]) == L"info")
        {
            std::cout << "account_sandbox: pid=" << GetCurrentProcessId() << '\n';
            return 0;
        }
        if (argc >= 2 && std::wstring_view(argv[1]) == L"run-native")
            return run_native(argc, argv);
        homegrowth::invalid_argument("account_sandbox_arguments", "Unknown account_sandbox command");
    }
}
