#pragma once
#include <Windows.h>
#include <utility>
#include "error/error.shared_leaf.h"

namespace account_sandbox::detail
{
struct handle
{
    HANDLE h = nullptr;
    handle() = default;
    explicit handle(HANDLE p) : h(p) {}
    ~handle() { if (h && h != INVALID_HANDLE_VALUE && !CloseHandle(h)) record_cleanup("CloseHandle", GetLastError()); }
    handle(const handle&) = delete;
    handle& operator=(const handle&) = delete;
    handle(handle&& other) noexcept : h(std::exchange(other.h, nullptr)) {}
    handle& operator=(handle&& other) noexcept
    {
        if (this != &other)
        {
            if (h && h != INVALID_HANDLE_VALUE && !CloseHandle(h)) record_cleanup("CloseHandle", GetLastError());
            h = std::exchange(other.h, nullptr);
        }
        return *this;
    }
    [[nodiscard]] HANDLE get() const { return h; }
    explicit operator bool() const { return h && h != INVALID_HANDLE_VALUE; }
};

struct local_alloc
{
    void* ptr = nullptr;
    explicit local_alloc(void* value = nullptr) : ptr(value) {}
    local_alloc(const local_alloc&) = delete;
    local_alloc& operator=(const local_alloc&) = delete;
    local_alloc(local_alloc&& other) noexcept : ptr(std::exchange(other.ptr, nullptr)) {}
    local_alloc& operator=(local_alloc&& other) noexcept
    {
        if (this != &other)
        {
            if (ptr && LocalFree(ptr)) record_cleanup("LocalFree", GetLastError());
            ptr = std::exchange(other.ptr, nullptr);
        }
        return *this;
    }
    ~local_alloc() { if (ptr && LocalFree(ptr)) record_cleanup("LocalFree", GetLastError()); }
    explicit operator bool() const { return ptr != nullptr; }
};
}
