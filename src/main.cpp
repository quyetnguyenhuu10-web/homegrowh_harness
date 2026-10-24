#include "account_sandbox/main.h"
#include "shell_tool/main.h"
#include "file_lock/main.h"
#include "credential/main.h"
#include "terminal_session/main.h"
#include "tool_runtime/main.h"
#include "terminal_runtime_v2/main.h"
#include "session_runtime_v2/main.h"
#include "mcp_client_runtime/main.h"
#include "edit_file/main.h"
#include "message_hub/main.h"
#include "computer_use_v2/main.h"
#include "stdin_dispatch.h"
#include "error.h"

#include <iostream>
#include <string_view>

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
            << "Run 'homegrowth_harness.exe -- terminal_runtime_v2 <ipc-name>' for the resident terminal owner.\n"
            << "Run 'homegrowth_harness.exe -- session_runtime_v2 <ipc-name>' for Session V2.\n"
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
int wmain(int argc, wchar_t** argv)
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
