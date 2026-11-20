#include "spawn.h"
namespace job_object::detail
{
namespace
{
std::wstring quote(const std::wstring& arg)
{
    std::wstring result = L"\"";
    std::size_t slash = 0;
    for (auto ch : arg)
    {
        if (ch == L'\\')
        {
            ++slash;
            continue;
        }
        if (ch == L'"')
        {
            result.append(slash * 2 + 1, L'\\');
            result.push_back(ch);
        }
        else
        {
            result.append(slash, L'\\');
            result.push_back(ch);
        }
        slash = 0;
    }
    result.append(slash * 2, L'\\');
    result.push_back(L'"');
    return result;
}
} // namespace
Result<PROCESS_INFORMATION> spawn(const std::vector<std::wstring>& argv)
{
    if (argv.empty() || argv[0].empty())
        return Result<PROCESS_INFORMATION>::failure(
            {"job_object", "spawn", "validation_error", "Executable is required", {}, {}});
    std::wstring cmd;
    for (const auto& arg : argv)
    {
        if (!cmd.empty())
            cmd += L' ';
        cmd += quote(arg);
    }
    if (cmd.size() >= 32767)
        return Result<PROCESS_INFORMATION>::failure({"job_object",
                                                     "spawn",
                                                     "validation_error",
                                                     "Windows command line too long",
                                                     {{{"characters", cmd.size()}}},
                                                     {}});
    std::vector<wchar_t> mutable_cmd(cmd.begin(), cmd.end());
    mutable_cmd.push_back(L'\0');
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    // Forward the supervisor's Host-owned stdio handles to its child. This
    // keeps Chat Workspace's one-line ready descriptor and shutdown pipe
    // functional through job_owner.exe, with no Node runtime intermediary.
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    PROCESS_INFORMATION child{};
    if (!CreateProcessW(nullptr, mutable_cmd.data(), nullptr, nullptr, TRUE, CREATE_SUSPENDED, nullptr,
                        nullptr, &startup, &child))
        return Result<PROCESS_INFORMATION>::failure(
            {"job_object",
             "spawn",
             "system_error",
             "CreateProcessW failed",
             {{{"api", "CreateProcessW"}, {"code", GetLastError()}, {"category", "win32"}}},
             {}});
    return Result<PROCESS_INFORMATION>::success(child);
}
} // namespace job_object::detail
