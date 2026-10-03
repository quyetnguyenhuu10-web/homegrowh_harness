#pragma once

#include <filesystem>
#include <string>

#if defined(__linux__)
#include <cerrno>
#include <unistd.h>
#endif

namespace sandbox::detail
{
    struct permission_resource final
    {
        std::filesystem::path path;
        std::wstring sid;
#if defined(__linux__)
        explicit permission_resource(int descriptor) noexcept : directory_fd(descriptor) {}
        ~permission_resource()
        {
            if (directory_fd >= 0 && ::close(directory_fd) != 0)
                cleanup_code = errno;
        }
        int directory_fd = -1;
        int cleanup_code = 0;
#else
        permission_resource() = default;
#endif
        permission_resource(const permission_resource&) = delete;
        permission_resource& operator=(const permission_resource&) = delete;
    };
}
