#include "executable.h"
#include "error/error.shared_leaf.h"
#include <Windows.h>
#include <vector>

namespace account_sandbox::detail
{
    std::filesystem::path resolve_executable(const std::filesystem::path& executable,
        const std::filesystem::path& working_directory, const std::wstring& search_path)
    {
        if (executable.empty() || executable.native().find(L'\0') != std::wstring::npos)
            invalid("Executable must be a nonempty path or command name without NUL");
        if (executable.is_absolute()) return executable;
        if (executable.has_root_name())
            invalid("Drive-relative executable paths are ambiguous; use a command name or a path relative to working_directory", executable);
        if (executable.has_parent_path()) return (working_directory / executable).lexically_normal();

        // Explicit search order matches shell discovery: cwd, then the PATH
        // captured from the caller. Do not fall back to the runner's own folder
        // or grant rights to the directories used for discovery.
        std::wstring directories = working_directory.wstring();
        if (!search_path.empty()) { directories.push_back(L';'); directories += search_path; }
        const auto extension = executable.has_extension() ? nullptr : L".exe";
        const DWORD required = SearchPathW(directories.c_str(), executable.c_str(), extension, 0, nullptr, nullptr);
        if (!required)
        {
            auto error = native_error("SearchPathW(executable size)", GetLastError(), "win32", executable);
            error.data.push_back({{"working_directory", working_directory.string()}});
            throw ErrorException(std::move(error));
        }
        std::vector<wchar_t> buffer(required);
        const DWORD copied = SearchPathW(directories.c_str(), executable.c_str(), extension,
            required, buffer.data(), nullptr);
        if (!copied) fail("SearchPathW(executable)", executable);
        if (copied >= required)
            throw ErrorException(Error{"account_sandbox", "resolve_executable", "size_changed",
                "Executable search result changed between sizing and retrieval",
                {{{"api", "SearchPathW"}, {"capacity", required}, {"returned", copied}}}, {}});
        return std::filesystem::path(std::wstring(buffer.data(), copied));
    }
}
