#include "enabled_admin.h"
#include "error/error.shared_leaf.h"
#include <cstddef>
#include <vector>

namespace account_sandbox::detail
{
bool enabled_admin(HANDLE token)
{
    DWORD size = 0;
    if (GetTokenInformation(token, TokenGroups, nullptr, 0, &size) ||
        GetLastError() != ERROR_INSUFFICIENT_BUFFER || !size) fail("GetTokenInformation(size)");
    std::vector<std::byte> buffer(size);
    if (!GetTokenInformation(token, TokenGroups, buffer.data(), size, &size))
        fail("GetTokenInformation");

    const auto* groups = reinterpret_cast<const TOKEN_GROUPS*>(buffer.data());
    for (DWORD i = 0; i < groups->GroupCount; ++i)
    {
        const auto& g = groups->Groups[i];
        if (IsWellKnownSid(g.Sid, WinBuiltinAdministratorsSid)
            && (g.Attributes & SE_GROUP_ENABLED) != 0) return true;
    }
    return false;
}
}
