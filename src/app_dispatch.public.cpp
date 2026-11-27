#include "app_dispatch.public.h"
#include "include/homegrowth_role_dispatch.h"
#include "include/homegrowth_stdin_dispatch.h"
#include "include/homegrowth_error.h"
#include "include/homegrowth_runtime_argv.h"

#include <mcp_runtime>
#include <computer_use_cli>
#include <account_sandbox_native_terminal>
#include <filesystem>
#include <condition_variable>
#include <mutex>


#include <iostream>
#include <string_view>
#include <string>
#include <vector>

// These tiny process-neutral adapters have one consumer: the multi-call
// dispatcher below. Keep argument validation and original native entrypoint
// invocation together, rather than independently compiled entry-to-entry
// wrappers with no other owners.
int homegrowth_file_lock_entry();
int homegrowth_credential_entry();
int homegrowth_tool_runtime_entry();
int homegrowth_edit_file_entry(int argc, char** const argv);
int homegrowth_message_hub_server_entry(int argc, char** argv);
int homegrowth_message_hub_client_entry(int argc, char** argv);
int homegrowth_session_runtime_v2_entry(int argc, char** argv);
int homegrowth_session_tool_executor_v2_entry();
int homegrowth_shell_tool_entry(int argc, char** argv);
int homegrowth_terminal_session_entry(int argc, char** argv);
int homegrowth_terminal_runtime_v2_entry(int argc, char** argv);

namespace homegrowth
{
    int computer_use_v2_main(int argc, wchar_t** argv)
    {
        try
        {
            return runtime_argv(argc, argv, "computer_use_v2_arguments").invoke(computer_use_cli::run);
        }
        catch (const std::exception& error)
        {
            return computer_use_cli::dispatch_error(error.what());
        }
    }

    namespace
    {
        // Shell, PTY session and terminal V2 all delegate to their original
        // native entrypoints. Convert argv once with the exact Win32 error
        // operation used by each former one-consumer wrapper.
        std::string utf8_argument(const wchar_t* value, std::string_view operation)
        {
            const int bytes = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS,
                value, -1, nullptr, 0, nullptr, nullptr);
            if (!bytes)
                throw account_sandbox::ErrorException(win32_error(operation, GetLastError()));
            std::string result(static_cast<std::size_t>(bytes), '\0');
            if (!WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS,
                    value, -1, result.data(), bytes, nullptr, nullptr))
                throw account_sandbox::ErrorException(win32_error(operation, GetLastError()));
            result.pop_back();
            return result;
        }

        int invoke_utf8_entry(int argc, wchar_t** argv,
            int (*entry)(int, char**), std::string_view operation)
        {
            std::vector<std::string> arguments;
            arguments.reserve(static_cast<std::size_t>(argc));
            for (int index = 0; index < argc; ++index)
                arguments.push_back(utf8_argument(argv[index], operation));
            std::vector<char*> pointers;
            pointers.reserve(arguments.size() + 1);
            for (auto& argument : arguments) pointers.push_back(argument.data());
            pointers.push_back(nullptr);
            return entry(argc, pointers.data());
        }
    }

    int shell_tool_main(int argc, wchar_t** argv)
    {
        return invoke_utf8_entry(argc, argv, homegrowth_shell_tool_entry,
            "WideCharToMultiByte(shell_tool argument)");
    }

    int terminal_session_main(int argc, wchar_t** argv)
    {
        return invoke_utf8_entry(argc, argv, homegrowth_terminal_session_entry,
            "WideCharToMultiByte(terminal_session argument)");
    }

    int terminal_runtime_v2_main(int argc, wchar_t** argv)
    {
        if ((argc != 2 && argc != 3) || argv[1] == nullptr || argv[1][0] == L'\0' ||
            (argc == 3 && (argv[2] == nullptr || argv[2][0] == L'\0')))
            invalid_argument("terminal_runtime_v2_arguments",
                "Expected a nonempty terminal IPC endpoint and optional owner pipe endpoint");
        const int exit_code = invoke_utf8_entry(argc, argv,
            homegrowth_terminal_runtime_v2_entry,
            "WideCharToMultiByte(terminal_runtime_v2 argument)");
        if (!exit_code) return 0;
        // Keep the original native failure status and its structured details.
        const char* operation = "terminal_runtime";
        if (exit_code == 3) operation = "listen_endpoint";
        else if (exit_code == 4) operation = "accept_endpoint";
        else if (exit_code == 5) operation = "listen_events";
        return report_error(HHError{"terminal_runtime_v2", operation,
            "process_exit", "Terminal runtime exited with a nonzero status",
            {{{"exit_code", exit_code}}}, {}}, exit_code);
    }

    int credential_main(int argc, wchar_t**)
    {
        if (argc != 1)
            invalid_argument("credential_arguments",
                "credential reads one JSON request from stdin; it accepts no arguments");
        return homegrowth_credential_entry();
    }

    int file_lock_main(int argc, wchar_t**)
    {
        if (argc != 1)
            invalid_argument("file_lock_arguments",
                "file_lock reads newline-delimited JSON from stdin; it accepts no arguments");
        return homegrowth_file_lock_entry();
    }

    int tool_runtime_main(int argc, wchar_t**)
    {
        if (argc != 1)
            invalid_argument("tool_runtime_arguments",
                "tool_runtime accepts no arguments; requests arrive on stdin");
        return homegrowth_tool_runtime_entry();
    }

    int edit_file_main(int argc, wchar_t** argv)
    {
        runtime_argv arguments(argc, argv, "edit_file_arguments");
        return arguments.invoke(homegrowth_edit_file_entry);
    }

    int mcp_client_runtime_main(int argc, wchar_t** argv)
    {
        runtime_argv arguments(argc, argv, "mcp_client_runtime_arguments");
        return arguments.invoke(mcp_runtime::run);
    }

    int message_hub_server_main(int argc, wchar_t** argv)
    {
        return runtime_argv(argc, argv, "message_hub_server_arguments")
            .invoke(homegrowth_message_hub_server_entry);
    }

    int message_hub_client_main(int argc, wchar_t** argv)
    {
        return runtime_argv(argc, argv, "message_hub_client_arguments")
            .invoke(homegrowth_message_hub_client_entry);
    }

    int session_runtime_v2_main(int argc, wchar_t** argv)
    {
        if (argc != 2 || !argv[1] || !argv[1][0])
            invalid_argument("session_runtime_v2_arguments", "Expected one nonempty IPC endpoint");
        runtime_argv arguments(argc, argv, "session_runtime_v2_arguments");
        return arguments.invoke(homegrowth_session_runtime_v2_entry);
    }

    int session_tool_executor_v2_main(int argc, wchar_t**)
    {
        if (argc != 1)
            invalid_argument("session_tool_executor_v2_arguments",
                "session_tool_executor_v2 accepts no arguments; requests arrive on private stdin");
        return homegrowth_session_tool_executor_v2_entry();
    }
}

namespace
{
    void print_usage()
    {
        std::cout
            << "Usage:\n"
            << "  homegrowth_harness.exe --stdin  (one JSON header on stdin)\n"
            << "  homegrowth_harness.exe -- <module> --stdin  (JSON arguments header)\n"
            << "  homegrowth_harness.exe -- <module> [arguments]  (legacy argv)\n"
            << "Stdin header: {\"module\":\"session_runtime_v2\",\"arguments\":[\"ipc-name\"]}\n"
            << "Only the first stdin line is consumed; subsequent bytes go to the module.\n"
            << "Modules:\n"
            << "  account_sandbox    Native Windows sandbox entrypoints\n"
            << "  shell_tool         Original Shell JSON toolcall-stdin protocol\n"
            << "  file_lock          Original line-delimited JSON locking protocol\n"
            << "  credential         Original credential JSON-stdin protocol\n"
            << "  terminal_session   Original terminal JSON-bootstrap and IPC protocol\n"
            << "  tool_runtime       Original one-shot JSON and stream JSONL tool protocols\n"
            << "  terminal_runtime_v2  Original resident terminal IPC/CBOR protocol\n"
            << "  session_runtime_v2  Original Session V2 IPC runtime\n"
            << "  session_tool_executor_v2  Native executor for approved Session operations\n"
            << "  mcp_client_runtime  MCP connection and tool service over Message Hub\n"
            << "  edit_file           Original batch edit toolcall protocol\n"
            << "  message_hub_server  Addressed IPC server: <endpoint> <workers> [limits]\n"
            << "  message_hub_client  Resident binary-framed client: <endpoint>\n"
            << "  computer_use_v2   Direct GUI Public APIs: --request-stdin | --jsonl | <operation> [JSON input]\n"
            << "Run 'homegrowth_harness.exe -- account_sandbox --help' for details.\n"
            << "Run 'homegrowth_harness.exe -- shell_tool --toolcall-stdin' for Shell.\n"
            << "Run 'homegrowth_harness.exe -- file_lock' for file locking.\n"
            << "Run 'homegrowth_harness.exe -- credential' with a JSON request on stdin.\n"
            << "Run 'homegrowth_harness.exe -- terminal_session <bootstrap-json>' for a terminal worker.\n"
            << "Run 'homegrowth_harness.exe -- tool_runtime' with tool JSON on stdin.\n"
            << "Run 'homegrowth_harness.exe -- terminal_runtime_v2 <ipc-name> [owner-pipe]' for the resident terminal owner.\n"
            << "Run 'homegrowth_harness.exe -- session_runtime_v2 <ipc-name>' for Session V2.\n"
            << "Run 'homegrowth_harness.exe -- session_tool_executor_v2' for resident tool execution.\n"
            << "Run 'homegrowth_harness.exe -- edit_file --toolcall-stdin' for batch edits.\n"
            << "Run 'homegrowth_harness.exe -- message_hub_server <endpoint> <workers>' for IPC.\n"
            << "Run 'homegrowth_harness.exe -- message_hub_client <endpoint>' for binary frames on stdin/stdout.\n"
            << "Run 'homegrowth_harness.exe -- computer_use_v2 --help' for GUI operations.\n";
    }

    int dispatch_module(int argc, wchar_t** argv)
    {
        const std::wstring_view module = argv[0];
        if (module == L"account_sandbox")
            return homegrowth::account_sandbox_main(argc, argv);
        if (module == L"shell_tool")
            return homegrowth::shell_tool_main(argc, argv);
        if (module == L"file_lock")
            return homegrowth::file_lock_main(argc, argv);
        if (module == L"credential")
            return homegrowth::credential_main(argc, argv);
        if (module == L"terminal_session")
            return homegrowth::terminal_session_main(argc, argv);
        if (module == L"tool_runtime")
            return homegrowth::tool_runtime_main(argc, argv);
        if (module == L"terminal_runtime_v2")
            return homegrowth::terminal_runtime_v2_main(argc, argv);
        if (module == L"session_runtime_v2")
            return homegrowth::session_runtime_v2_main(argc, argv);
        if (module == L"session_tool_executor_v2")
            return homegrowth::session_tool_executor_v2_main(argc, argv);
        if (module == L"mcp_client_runtime")
            return homegrowth::mcp_client_runtime_main(argc, argv);
        if (module == L"edit_file")
            return homegrowth::edit_file_main(argc, argv);
        if (module == L"message_hub_server")
            return homegrowth::message_hub_server_main(argc, argv);
        if (module == L"message_hub_client")
            return homegrowth::message_hub_client_main(argc, argv);
        if (module == L"computer_use_v2")
            return homegrowth::computer_use_v2_main(argc, argv);
        homegrowth::invalid_argument("dispatch", "Unknown module");
    }
}

// A single OS entrypoint dispatches separate invocations of the same binary.
// A role is a function, not another C++ main() symbol or an in-process thread.
int homegrowth::dispatch_application(int argc, wchar_t** argv)
{
    try
    {
        if (argc == 2 && std::wstring_view(argv[1]) == L"--help")
        {
            print_usage();
            return 0;
        }
        if (argc == 2 && std::wstring_view(argv[1]) == L"--stdin")
        {
            homegrowth::stdin_dispatch request;
            return dispatch_module(request.argc(), request.argv());
        }
        if (argc >= 3 && std::wstring_view(argv[1]) == L"--")
        {
            if (argc == 4 && std::wstring_view(argv[3]) == L"--stdin")
            {
                homegrowth::stdin_dispatch request(argv[2]);
                return dispatch_module(request.argc(), request.argv());
            }
            return dispatch_module(argc - 2, argv + 2);
        }

        // Compatibility with account_sandbox::run() and its native ConPTY
        // bootstrap. Both launch their trusted executable with these private
        // arguments. They can therefore launch this same .exe without renaming
        // it or changing their established argument protocol.
        if (argc >= 2 && (std::wstring_view(argv[1]) == L"--worker"
            || std::wstring_view(argv[1]) == L"--native-terminal"))
            return homegrowth::account_sandbox_main(argc, argv);

        if (argc == 1)
        {
            print_usage();
            return 0;
        }
        homegrowth::invalid_argument("dispatch",
            "Unknown module or missing '--' module separator");
    }
    catch (const account_sandbox::ErrorException& failure)
    {
        return homegrowth::report_error(failure.error(),
            failure.error().type == "invalid_argument" ? 2 : 1);
    }
    catch (const std::exception& failure)
    {
        return homegrowth::report_error(homegrowth::capture_error(failure, "dispatch"));
    }
    catch (...)
    {
        return homegrowth::report_error(homegrowth::unknown_error("dispatch"));
    }
}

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
