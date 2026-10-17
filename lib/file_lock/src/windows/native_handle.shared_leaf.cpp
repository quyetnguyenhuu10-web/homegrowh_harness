#include "native_handle.shared_leaf.h"

#define NOMINMAX
#include <Windows.h>
#include <utility>

namespace file_lock::detail
{
    NativeHandle::NativeHandle(void* native, std::string file_path) noexcept
        : handle(native), path(std::move(file_path)) {}

    NativeHandle::~NativeHandle() noexcept
    {
        if (handle != INVALID_HANDLE_VALUE) CloseHandle(static_cast<HANDLE>(handle));
    }
}
