#include "filesystem_access.h"
#if defined(_WIN32)
#include "window/filesystem.h"
#elif defined(__linux__)
#include "linux/filesystem.h"
#else
#error "Unsupported operating system"
#endif

namespace sandbox::detail::filesystem
{
    registry_result apply_permissions(
        const std::vector<registry_request>& requests, registry_mode mode)
    {
#if defined(_WIN32)
        return windows::apply_permissions(requests, mode);
#elif defined(__linux__)
        return linux::apply_permissions(requests, mode);
#endif
    }

    release_result release_permissions(const std::filesystem::path& path)
    {
#if defined(_WIN32)
        return windows::release_permissions(path);
#elif defined(__linux__)
        return linux::release_permissions(path);
#endif
    }
}

