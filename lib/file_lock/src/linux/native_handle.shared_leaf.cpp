#include "native_handle.shared_leaf.h"

#include <unistd.h>
#include <utility>

namespace file_lock::detail
{
    NativeHandle::NativeHandle(int native, std::string file_path) noexcept
        : fd(native), path(std::move(file_path)) {}

    NativeHandle::~NativeHandle() noexcept
    {
        if (fd >= 0) ::close(fd);
    }
}
