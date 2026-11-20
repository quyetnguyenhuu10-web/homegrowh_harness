#include "native_handle.shared_leaf.h"
// @shared-leaf-reason: Linux lock creation and release paths share one move-only file descriptor ownership primitive whose destructor closes the exact native resource.
// @shared-leaf-alternatives: Public-only descriptor ownership cannot cover leaf-local failures and stack unwinding; independent leaf wrappers would duplicate close lifecycle rules.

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
