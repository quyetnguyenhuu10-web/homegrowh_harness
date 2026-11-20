#pragma once
// @shared-leaf-reason: Named-pipe handles and their RAII closing semantics live across independent Windows
// listen, accept, connect, read, write, and interrupt operations.
// @shared-leaf-alternatives: Per-leaf handle wrappers would create competing lifetime owners; Public cannot
// hold the native listener/connection across independently compiled transport calls.
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <atomic>
#include <mutex>
#include <string>
#include <utility>

namespace message_hub::detail
{
using Native = HANDLE;
inline Native invalid_native() { return INVALID_HANDLE_VALUE; }
inline bool is_valid_pipe(Native native) { return native && native != INVALID_HANDLE_VALUE; }
inline void close_native(Native native)
{
    if (is_valid_pipe(native))
        CloseHandle(native);
}

struct Transport
{
    Native native = invalid_native();
    std::mutex write_mutex;
    std::atomic<bool> stopped{false};
    explicit Transport(Native handle);
    ~Transport();
    Transport(const Transport&) = delete;
    Transport& operator=(const Transport&) = delete;
};

struct Listener
{
    std::atomic<Native> native{invalid_native()};
    std::string endpoint;
    explicit Listener(Native handle, std::string path);
    ~Listener();
    Listener(const Listener&) = delete;
    Listener& operator=(const Listener&) = delete;
};
} // namespace message_hub::detail
