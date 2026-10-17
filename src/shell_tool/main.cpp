#include "main.h"
#include "../error.h"

#include <Windows.h>

#include <limits>
#include <string>
#include <vector>

// The original lib/shell/executable/shell.cpp is compiled with its main
// symbol renamed ONLY for homegrowth_harness_cli. This avoids duplicating
// protocol logic or changing the separately built shell_tool.exe.
int homegrowth_shell_tool_entry(int argc, char** argv);

namespace
{
    std::string utf8_argument(const wchar_t* value)
    {
        const int length = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS,
            value, -1, nullptr, 0, nullptr, nullptr);
        if (length == 0)
            throw account_sandbox::ErrorException(homegrowth::win32_error(
                "WideCharToMultiByte(shell_tool argument)", GetLastError()));
        std::string converted(static_cast<std::size_t>(length), '\0');
        if (!WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS,
                value, -1, converted.data(), length, nullptr, nullptr))
            throw account_sandbox::ErrorException(homegrowth::win32_error(
                "WideCharToMultiByte(shell_tool argument)", GetLastError()));
        converted.pop_back(); // Strip only the OS-added terminating NUL.
        return converted;
    }
}

namespace homegrowth
{
    int shell_tool_main(int argc, wchar_t** argv)
    {
        std::vector<std::string> arguments;
        arguments.reserve(static_cast<std::size_t>(argc));
        for (int index = 0; index < argc; ++index)
            arguments.push_back(utf8_argument(argv[index]));

        // Keep C argv pointers owned by the strings for this synchronous call.
        std::vector<char*> pointers;
        pointers.reserve(arguments.size() + 1);
        for (auto& argument : arguments) pointers.push_back(argument.data());
        pointers.push_back(nullptr);
        return homegrowth_shell_tool_entry(argc, pointers.data());
    }
}
