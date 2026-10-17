#pragma once

#include <string>

namespace file_lock::detail
{
    // Single owner of the live Windows handle across independent native leaves.
    struct NativeHandle final
    {
        explicit NativeHandle(void* native, std::string file_path) noexcept;
        ~NativeHandle() noexcept;
        NativeHandle(const NativeHandle&) = delete;
        NativeHandle& operator=(const NativeHandle&) = delete;

        void* handle;
        std::string path;
    };
}
