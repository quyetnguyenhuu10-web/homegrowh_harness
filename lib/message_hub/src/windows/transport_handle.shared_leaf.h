#pragma once
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <atomic>
#include <mutex>
#include <string>
#include <utility>

namespace message_hub::detail {
using Native = HANDLE;
inline Native invalid_native() { return INVALID_HANDLE_VALUE; }
inline bool is_valid(Native native) { return native && native != INVALID_HANDLE_VALUE; }
inline void close_native(Native native) { if (is_valid(native)) CloseHandle(native); }

struct Transport {
    Native native = invalid_native();
    std::mutex write_mutex;
    std::atomic<bool> stopped{false};
    explicit Transport(Native handle) : native(handle) {}
    ~Transport() { close_native(native); }
    Transport(const Transport&) = delete;
    Transport& operator=(const Transport&) = delete;
};

struct Listener {
    std::atomic<Native> native{invalid_native()};
    std::string endpoint;
    explicit Listener(Native handle, std::string path)
        : native(handle), endpoint(std::move(path)) {}
    ~Listener() { close_native(native.load()); }
    Listener(const Listener&) = delete;
    Listener& operator=(const Listener&) = delete;
};
} // namespace message_hub::detail
