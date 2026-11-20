#include "resource.h"
#include "../error/error.shared_leaf.h"

namespace account_sandbox::detail
{
handle::~handle()
{
    if (h && h != INVALID_HANDLE_VALUE && !CloseHandle(h))
        record_cleanup("CloseHandle", GetLastError());
}

handle& handle::operator=(handle&& other) noexcept
{
    if (this != &other)
    {
        if (h && h != INVALID_HANDLE_VALUE && !CloseHandle(h))
            record_cleanup("CloseHandle", GetLastError());
        h = std::exchange(other.h, nullptr);
    }
    return *this;
}

local_alloc& local_alloc::operator=(local_alloc&& other) noexcept
{
    if (this != &other)
    {
        if (ptr && LocalFree(ptr))
            record_cleanup("LocalFree", GetLastError());
        ptr = std::exchange(other.ptr, nullptr);
    }
    return *this;
}

local_alloc::~local_alloc()
{
    if (ptr && LocalFree(ptr))
        record_cleanup("LocalFree", GetLastError());
}
} // namespace account_sandbox::detail
