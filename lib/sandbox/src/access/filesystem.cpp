#include "filesystem_access.h"
#if defined(_WIN32)
#include "windows/access/filesystem.h"
#elif defined(__linux__)
#include "linux/access/filesystem.h"
#else
#error "Unsupported operating system"
#endif

namespace sandbox::detail::filesystem
{
    registry_result apply_permissions(
        const registry_request& request, registry_mode mode)
    {
#if defined(_WIN32)
        return windows::apply_permissions(request, mode);
#elif defined(__linux__)
        return linux::apply_permissions(request, mode);
#endif
    }

    registry_result reuse_permissions(const registry_request& request)
    {
#if defined(_WIN32)
        return windows::reuse_permissions(request);
#elif defined(__linux__)
        return linux::reuse_permissions(request);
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

