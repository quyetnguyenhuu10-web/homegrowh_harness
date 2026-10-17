#include "main.h"
#include "../error.h"

#include <Windows.h>

#include <string>
#include <string_view>
#include <vector>

// Compile the original resident daemon's main with its symbol renamed only
// in the opt-in multi-call build. Do not change its IPC/CBOR or PTY behavior.
int homegrowth_terminal_runtime_v2_entry(int argc, char** argv);

namespace
{
    std::string utf8_argument(const wchar_t* input)
    {
        const int bytes = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS,
            input, -1, nullptr, 0, nullptr, nullptr);
        if (!bytes)
            throw account_sandbox::ErrorException(homegrowth::win32_error(
                "WideCharToMultiByte(terminal_runtime_v2 argument)", GetLastError()));
        std::string output(static_cast<std::size_t>(bytes), '\0');
        if (!WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS,
                input, -1, output.data(), bytes, nullptr, nullptr))
            throw account_sandbox::ErrorException(homegrowth::win32_error(
                "WideCharToMultiByte(terminal_runtime_v2 argument)", GetLastError()));
        output.pop_back();
        return output;
    }
}

namespace homegrowth
{
    int terminal_runtime_v2_main(int argc, wchar_t** argv)
    {
        if (argc != 2 || argv[1] == nullptr || argv[1][0] == L'\0')
            invalid_argument("terminal_runtime_v2_arguments",
                "Expected a nonempty terminal IPC endpoint");

        std::vector<std::string> arguments;
        arguments.reserve(static_cast<std::size_t>(argc));
        for (int index = 0; index < argc; ++index)
            arguments.emplace_back(utf8_argument(argv[index]));

        // Preserve the original runtime argument, without interpreting or
        // rewriting the IPC endpoint. Only the Unicode transport changes.
        std::vector<char*> pointers;
        pointers.reserve(arguments.size() + 1);
        for (auto& argument : arguments) pointers.push_back(argument.data());
        pointers.push_back(nullptr);

        const int exit_code = homegrowth_terminal_runtime_v2_entry(argc, pointers.data());
        if (!exit_code) return 0;

        // Legacy daemon startup failures returned only 2/3/4/5 (no stderr).
        // Expose that original code as structured data instead of guessing an
        // OS error code or silently swallowing the underlying failure.
        const char* operation = "terminal_runtime";
        if (exit_code == 3) operation = "listen_endpoint";
        else if (exit_code == 4) operation = "accept_endpoint";
        else if (exit_code == 5) operation = "listen_events";
        return report_error(HHError{"terminal_runtime_v2", operation,
            "process_exit", "Terminal runtime exited with a nonzero status",
            {{{"exit_code", exit_code}}}, {}}, exit_code);
    }
}
