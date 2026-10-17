#pragma once
#include <sys/socket.h>
#include <unistd.h>
#include <atomic>
#include <mutex>
#include <string>
#include <utility>

namespace message_hub::detail {
using Native = int;
inline Native invalid_native() { return -1; }
inline bool is_valid(Native native) { return native >= 0; }
inline void close_native(Native native) { if (is_valid(native)) ::close(native); }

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
    ~Listener() {
        close_native(native.load());
        if (!endpoint.empty()) ::unlink(endpoint.c_str());
    }
    Listener(const Listener&) = delete;
    Listener& operator=(const Listener&) = delete;
};
} // namespace message_hub::detail
