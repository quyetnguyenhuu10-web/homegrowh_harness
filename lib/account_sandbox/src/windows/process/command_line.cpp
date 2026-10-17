#include "command_line.h"
namespace account_sandbox::detail
{
std::wstring command_line(const std::filesystem::path& executable,
    const std::vector<std::wstring>& args)
{
    // Quote each argument here rather than calling another leaf operation.
    // The shell quoting contract is unchanged.
    const auto program = executable.wstring();
    std::wstring cmd;
    for (std::size_t index = 0; index <= args.size(); ++index)
    {
        const std::wstring_view s = index == 0
            ? std::wstring_view(program) : std::wstring_view(args[index - 1]);
        if (index) cmd.push_back(L' ');
        // cmd.exe /C treats even a fully quoted simple argument as command
        // text containing a leading quote. Quote only when needed.
        if (!s.empty() && s.find_first_of(L" \t\n\v\"") == std::wstring_view::npos)
        {
            cmd.append(s);
            continue;
        }
        cmd.push_back(L'"');
        unsigned backslashes = 0;
        for (wchar_t c : s)
        {
            if (c == L'\\') { ++backslashes; continue; }
            if (c == L'"')
            {
                cmd.append(backslashes * 2 + 1, L'\\');
                cmd.push_back(c);
            }
            else
            {
                cmd.append(backslashes, L'\\');
                cmd.push_back(c);
            }
            backslashes = 0;
        }
        cmd.append(backslashes * 2, L'\\');
        cmd.push_back(L'"');
    }
    return cmd;
}

}
