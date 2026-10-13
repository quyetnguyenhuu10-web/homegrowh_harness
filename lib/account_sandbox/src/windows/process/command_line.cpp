#include "command_line.h"
namespace account_sandbox::detail
{
std::wstring quote(std::wstring_view s)
{
    // cmd.exe /C treats even a fully quoted simple argument as command
    // text containing a leading quote. The Windows argv rules do not
    // require quoting arguments that contain no whitespace or quotes.
    if (!s.empty() && s.find_first_of(L" \t\n\v\"") == std::wstring_view::npos)
        return std::wstring(s);
    std::wstring text = L"\"";
    unsigned backslashes = 0;
    for (wchar_t c : s)
    {
        if (c == L'\\') { ++backslashes; continue; }
        if (c == L'"')
        {
            text.append(backslashes * 2 + 1, L'\\');
            text.push_back(c);
        }
        else
        {
            text.append(backslashes, L'\\');
            text.push_back(c);
        }
        backslashes = 0;
    }
    text.append(backslashes * 2, L'\\');
    return text + L'"';
}

std::wstring command_line(const std::filesystem::path& executable,
    const std::vector<std::wstring>& args)
{
    std::wstring cmd = quote(executable.wstring());
    for (const auto& s : args) cmd += L" " + quote(s);
    return cmd;
}

}
