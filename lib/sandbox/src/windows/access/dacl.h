#pragma once

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>

#include "../../error/error.h"

#include <filesystem>
#include <vector>

namespace sandbox::detail::filesystem::windows
{
    [[nodiscard]] Result<std::vector<unsigned char>> without_capability_sid(
        const std::filesystem::path& path,
        PACL original,
        PSID sid);

    [[nodiscard]] Result<void> write_object_dacl(
        const std::filesystem::path& path,
        PACL dacl,
        PSECURITY_DESCRIPTOR original);
}