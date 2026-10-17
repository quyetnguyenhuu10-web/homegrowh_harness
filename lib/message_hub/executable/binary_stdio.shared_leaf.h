#pragma once
#include <message_hub/message_hub.h>
#include <cstdio>
#include <mutex>
#include <string>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

namespace message_hub::executable {
inline void configure_binary_stdio() {
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
}

// Framing matches the IPC transport: uint32 LE size + typed binary body.
struct Output {
    std::mutex mutex;
    bool write(std::span<const std::uint8_t> bytes) {
        if (bytes.empty() || bytes.size() > 16 * 1024 * 1024) return false;
        const auto size = static_cast<std::uint32_t>(bytes.size());
        const unsigned char length[4]{
            static_cast<unsigned char>(size), static_cast<unsigned char>(size >> 8),
            static_cast<unsigned char>(size >> 16), static_cast<unsigned char>(size >> 24)
        };
        std::lock_guard guard(mutex);
        return std::fwrite(length, 1, 4, stdout) == 4 &&
               std::fwrite(bytes.data(), 1, size, stdout) == size &&
               std::fflush(stdout) == 0;
    }
};

inline Result<std::optional<Bytes>> input() {
    unsigned char length[4]{};
    if (std::fread(length, 1, 1, stdin) != 1) {
        if (std::feof(stdin)) return Result<std::optional<Bytes>>::success(std::nullopt);
        return Result<std::optional<Bytes>>::failure(
            {"message_hub_client", "read_input", "system_error", "Failed to read stdin frame", {}, {}});
    }
    if (std::fread(length + 1, 1, 3, stdin) != 3)
        return Result<std::optional<Bytes>>::failure(
            {"message_hub_client", "read_input", "protocol_error", "Truncated frame header", {}, {}});
    const std::uint32_t size = std::uint32_t(length[0]) |
        (std::uint32_t(length[1]) << 8) | (std::uint32_t(length[2]) << 16) |
        (std::uint32_t(length[3]) << 24);
    if (size == 0 || size > 16 * 1024 * 1024)
        return Result<std::optional<Bytes>>::failure(
            {"message_hub_client", "read_input", "protocol_error", "Invalid frame length", {}, {}});
    Bytes bytes(size);
    if (std::fread(bytes.data(), 1, size, stdin) != size)
        return Result<std::optional<Bytes>>::failure(
            {"message_hub_client", "read_input", "protocol_error", "Truncated frame body", {}, {}});
    return Result<std::optional<Bytes>>::success(std::move(bytes));
}

inline Error invalid(std::string operation, std::string message) {
    return {"message_hub_client", std::move(operation), "invalid_argument",
            std::move(message), {}, {}};
}
} // namespace message_hub::executable
