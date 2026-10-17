#include "main.h"
#include "../error.h"

#include <Windows.h>

#include <string>
#include <vector>

// Reuse terminal_session.exe's PTY, IPC and error implementation, renaming
// only its main() symbol in this opt-in executable.
int homegrowth_terminal_session_entry(int argc, char** argv);

namespace
{
    std::string to_utf8(const wchar_t* argument)
    {
        const int bytes = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS,
            argument, -1, nullptr, 0, nullptr, nullptr);
        if (bytes == 0)
            throw account_sandbox::ErrorException(homegrowth::win32_error(
                "WideCharToMultiByte(terminal_session argument)", GetLastError()));
        std::string value(static_cast<std::size_t>(bytes), '\0');
        if (!WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS,
                argument, -1, value.data(), bytes, nullptr, nullptr))
            throw account_sandbox::ErrorException(homegrowth::win32_error(
                "WideCharToMultiByte(terminal_session argument)", GetLastError()));
        value.pop_back();
        return value;
    }
}

namespace homegrowth
{
    int terminal_session_main(int argc, wchar_t** argv)
    {
        std::vector<std::string> arguments;
        arguments.reserve(static_cast<std::size_t>(argc));
        for (int i = 0; i < argc; ++i)
            arguments.push_back(to_utf8(argv[i]));

        std::vector<char*> pointers;
        pointers.reserve(arguments.size() + 1);
        for (auto& argument : arguments) pointers.push_back(argument.data());
        pointers.push_back(nullptr);
        return homegrowth_terminal_session_entry(argc, pointers.data());
    }
}
