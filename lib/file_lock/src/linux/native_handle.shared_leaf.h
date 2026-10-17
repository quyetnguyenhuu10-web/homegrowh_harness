#pragma once

#include <string>

namespace file_lock::detail
{
    // Single owner of the live Linux descriptor across independent native leaves.
    struct NativeHandle final
    {
        explicit NativeHandle(int native, std::string file_path) noexcept;
        ~NativeHandle() noexcept;
        NativeHandle(const NativeHandle&) = delete;
        NativeHandle& operator=(const NativeHandle&) = delete;

        int fd;
        std::string path;
    };
}
