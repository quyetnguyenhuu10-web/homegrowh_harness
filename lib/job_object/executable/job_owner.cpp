#include <job_object>
#include <Windows.h>
#include <iostream>
#include <string_view>
#include <limits>

namespace
{
BOOL WINAPI on_console_event(DWORD event)
{
    // Let the Bun child handle Ctrl+C. Owner must stay alive to close Job.
    return event == CTRL_C_EVENT || event == CTRL_BREAK_EVENT ? TRUE : FALSE;
}
} // namespace
int wmain(int argc, wchar_t** argv)
{
    if (argc == 2 && std::wstring_view(argv[1]) == L"--help")
    {
        std::wcerr << L"Usage: job_owner.exe [--parent-pid <pid>] [--] <command> [args...]\n";
        return 0;
    }
    int first = 1;
    std::optional<std::uint32_t> parent_pid;
    if (argc > 1 && std::wstring_view(argv[1]) == L"--parent-pid")
    {
        if (argc < 4)
        {
            std::wcerr << L"Missing parent PID or child executable\n";
            return 2;
        }
        std::wstring text(argv[2]);
        if (text.empty() || text.find_first_not_of(L"0123456789") != std::wstring::npos)
        {
            std::wcerr << L"Invalid parent PID\n";
            return 2;
        }
        try
        {
            auto number = std::stoull(text);
            if (number == 0 || number > std::numeric_limits<std::uint32_t>::max())
                return 2;
            parent_pid = static_cast<std::uint32_t>(number);
        }
        catch (...)
        {
            std::wcerr << L"Invalid parent PID\n";
            return 2;
        }
        first = 3;
    }
    if (first < argc && std::wstring_view(argv[first]) == L"--")
        ++first;
    if (first >= argc)
    {
        std::wcerr << L"Usage: job_owner.exe [--parent-pid <pid>] [--] <command> [args...]\n";
        return 2;
    }
    if (!SetConsoleCtrlHandler(on_console_event, TRUE))
    {
        std::cerr << nlohmann::json(
                         job_object::Error{"job_object",
                                           "job_owner",
                                           "system_error",
                                           "SetConsoleCtrlHandler failed",
                                           {{{"code", GetLastError()}, {"api", "SetConsoleCtrlHandler"}}},
                                           {}})
                         .dump()
                  << '\n';
        return 1;
    }
    // Instruct trusted runtime components to remain under the CLI owner,
    // rather than requesting Windows CREATE_BREAKAWAY_FROM_JOB.
    if (!SetEnvironmentVariableW(L"HH_CLI_JOB_BOUND", L"1"))
    {
        std::cerr << nlohmann::json(
                         job_object::Error{"job_object",
                                           "job_owner",
                                           "system_error",
                                           "SetEnvironmentVariableW failed",
                                           {{{"code", GetLastError()}, {"api", "SetEnvironmentVariableW"}}},
                                           {}})
                         .dump()
                  << '\n';
        return 1;
    }
    auto outcome = job_object::run(std::vector<std::wstring>(argv + first, argv + argc), parent_pid);
    if (!outcome)
    {
        std::cerr << nlohmann::json(*outcome.error).dump() << '\n';
        return 1;
    }
    return static_cast<int>(*outcome.value);
}
