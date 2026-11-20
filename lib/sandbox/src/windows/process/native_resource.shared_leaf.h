#pragma once

// @shared-leaf-reason: Native HANDLE, LocalAlloc and SID owners cross independent
// pipe, Job and AppContainer leaf return/storage contracts; their unique identity
// must retain the matching native deleter until the owning scope releases it.
// @shared-leaf-alternatives: Public sequencing cannot replace a move-only resource
// type in a leaf result. Merging unrelated Job/pipe/security operations or private
// copies would couple operations or duplicate ownership semantics. This primitive
// only adopts/releases native storage; it performs no process workflow or policy.

#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <Windows.h>

#include <memory>

namespace sandbox::detail::process::windows
{
struct handle_closer
{
    void operator()(void* value) const noexcept
    {
        if (value != nullptr && value != INVALID_HANDLE_VALUE)
            CloseHandle(static_cast<HANDLE>(value));
    }
};

using unique_handle = std::unique_ptr<void, handle_closer>;

inline unique_handle own_handle(HANDLE handle) noexcept { return unique_handle(handle); }

struct local_free_deleter
{
    void operator()(void* value) const noexcept
    {
        if (value != nullptr)
            LocalFree(value);
    }
};

using unique_local_memory = std::unique_ptr<void, local_free_deleter>;

struct free_sid_deleter
{
    void operator()(void* value) const noexcept
    {
        if (value != nullptr)
            FreeSid(value);
    }
};

using unique_sid = std::unique_ptr<void, free_sid_deleter>;
} // namespace sandbox::detail::process::windows
