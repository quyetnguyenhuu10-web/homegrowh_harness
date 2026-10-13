#pragma once
#include <filesystem>
#include <string>

namespace account_sandbox::detail
{
    // Discovery only: this never adds a filesystem grant or changes identity.
    std::filesystem::path resolve_executable(const std::filesystem::path& executable,
        const std::filesystem::path& working_directory, const std::wstring& search_path);
}
