#pragma once

#include "state.h"

namespace sandbox::detail::filesystem::windows
{
    void refresh_one(
        const registry_request& request, const std::filesystem::path& state_path,
        registry_result& result);

    void release_one(
        const registry_entry& snapshot, const std::filesystem::path& state_path,
        release_result& result);
}
