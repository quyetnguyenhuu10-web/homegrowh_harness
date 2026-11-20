#include "native_handle.shared_leaf.h"
// @shared-leaf-reason: Windows lock creation and release paths share one move-only HANDLE ownership primitive
// whose destructor closes the exact native resource.
// @shared-leaf-alternatives: Public-only handle ownership cannot cover leaf-local failures and stack
// unwinding; independent leaf wrappers would duplicate CloseHandle lifecycle rules.

#define NOMINMAX
#include <Windows.h>
#include <utility>

namespace file_lock::detail
{
NativeHandle::NativeHandle(void* native, std::string file_path) noexcept
    : handle(native), path(std::move(file_path))
{
}

NativeHandle::~NativeHandle() noexcept
{
    if (handle != INVALID_HANDLE_VALUE)
        CloseHandle(static_cast<HANDLE>(handle));
}
} // namespace file_lock::detail
