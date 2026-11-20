#pragma once

/** Executable dispatch's public declaration-only contract. One original
 * Windows multicall binary selects existing module entrypoints; each module
 * retains its independent implementation, local own-header and OS ABI. */
namespace homegrowth
{
    int account_sandbox_main(int argc, wchar_t** argv);
    int shell_tool_main(int argc, wchar_t** argv);
    int file_lock_main(int argc, wchar_t** argv);
    int credential_main(int argc, wchar_t** argv);
    int terminal_session_main(int argc, wchar_t** argv);
    int tool_runtime_main(int argc, wchar_t** argv);
    int terminal_runtime_v2_main(int argc, wchar_t** argv);
    int session_runtime_v2_main(int argc, wchar_t** argv);
    int mcp_client_runtime_main(int argc, wchar_t** argv);
    int edit_file_main(int argc, wchar_t** argv);
    int message_hub_server_main(int argc, wchar_t** argv);
    int message_hub_client_main(int argc, wchar_t** argv);
    int computer_use_v2_main(int argc, wchar_t** argv);
}
