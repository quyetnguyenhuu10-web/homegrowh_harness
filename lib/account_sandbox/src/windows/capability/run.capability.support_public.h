#pragma once

#include <filesystem>
#include <string>

namespace account_sandbox::detail
{
    // Codex cap.rs equivalent: persist a different capability SID for each
    // canonical writable root. The store must be outside all writable roots.
    std::wstring load_or_create_workspace_cap_sid(
        const std::filesystem::path& private_store_directory,
        const std::filesystem::path& writable_root,
        const std::wstring& trusted_host_sid);
}
