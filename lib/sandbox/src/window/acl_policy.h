#pragma once
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include <registry.h>

namespace sandbox::detail::filesystem::windows
{
    struct capability_ace
    {
        PSID sid;
        ACCESS_MASK mask;
        BYTE flags;
        bool deny;
        bool basic;
    };
    std::optional<capability_ace> read_capability_ace(const std::filesystem::path& path, void* raw);
    ACCESS_MASK requested_access(permission access, bool directory);
    bool matches_capability_acl(
        const std::filesystem::path& path, PACL dacl, PSID sid, permission access, bool directory);
}

