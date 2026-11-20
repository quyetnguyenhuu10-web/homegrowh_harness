// One native framing leaf for both supported platforms.
// OS branches retain their native resource and error semantics; no forwarding layer.
#if defined(_WIN32)

#include "channel_frame.h"

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <stdexcept>
#include <string>
#include <system_error>

namespace terminal::detail
{
namespace
{
// The top bit marks a continuation frame; the remaining bits are the
// length of this physical frame. Single-frame messages keep the old
// wire format, so small requests need no protocol translation.
constexpr std::uint32_t continuation_flag = 0x80000000u;
constexpr std::uint32_t length_mask = ~continuation_flag;
constexpr std::size_t max_frame_bytes = 16 * 1024 * 1024;
constexpr std::size_t max_message_bytes = 256 * 1024 * 1024;

[[noreturn]] void os_error(const char* operation)
{
    throw std::system_error(static_cast<int>(GetLastError()), std::system_category(), operation);
}
void exact_read(HANDLE handle, char* data, std::size_t size)
{
    while (size)
    {
        DWORD count = 0;
        if (!ReadFile(handle, data, static_cast<DWORD>((std::min)(size, std::size_t(65536))), &count,
                      nullptr))
            os_error("ReadFile(terminal IPC)");
        if (count == 0)
            throw std::runtime_error("terminal IPC closed before complete frame");
        data += count;
        size -= count;
    }
}
void exact_write(HANDLE handle, const char* data, std::size_t size)
{
    while (size)
    {
        DWORD count = 0;
        if (!WriteFile(handle, data, static_cast<DWORD>((std::min)(size, std::size_t(65536))), &count,
                       nullptr))
            os_error("WriteFile(terminal IPC)");
        if (count == 0)
            throw std::runtime_error("terminal IPC write returned zero bytes");
        data += count;
        size -= count;
    }
}
} // namespace
nlohmann::json receive_frame(HANDLE handle)
{
    std::string data;
    bool continued = false;
    do
    {
        std::array<std::uint8_t, 4> header{};
        exact_read(handle, reinterpret_cast<char*>(header.data()), header.size());
        const std::uint32_t encoded = std::uint32_t(header[0]) | (std::uint32_t(header[1]) << 8) |
                                      (std::uint32_t(header[2]) << 16) | (std::uint32_t(header[3]) << 24);
        const std::size_t size = encoded & length_mask;
        continued = (encoded & continuation_flag) != 0;
        if (size > max_frame_bytes)
            throw std::runtime_error("terminal IPC frame exceeds 16 MiB");
        if (!size || (continued && size != max_frame_bytes))
            throw std::runtime_error("terminal IPC invalid continuation frame length");
        if (size > max_message_bytes - data.size())
            throw std::runtime_error("terminal IPC message exceeds 256 MiB");
        const auto offset = data.size();
        data.resize(offset + size);
        exact_read(handle, data.data() + offset, size);
    } while (continued);
    return nlohmann::json::parse(data);
}
void send_frame(HANDLE handle, const nlohmann::json& message)
{
    const std::string data = message.dump();
    if (data.size() > max_message_bytes)
        throw std::invalid_argument("terminal IPC message exceeds 256 MiB");
    for (std::size_t offset = 0; offset < data.size();)
    {
        const auto size = (std::min)(max_frame_bytes, data.size() - offset);
        const bool continued = offset + size < data.size();
        const auto n = static_cast<std::uint32_t>(size) | (continued ? continuation_flag : 0u);
        const std::array<char, 4> header{char(n), char(n >> 8), char(n >> 16), char(n >> 24)};
        exact_write(handle, header.data(), header.size());
        exact_write(handle, data.data() + offset, size);
        offset += size;
    }
}
} // namespace terminal::detail

#elif defined(__linux__)

#include "channel_frame.h"

#include <algorithm>
#include <cerrno>
#include <cstddef>
#include <cstdint>
#include <stdexcept>
#include <string>
#include <system_error>
#include <sys/socket.h>
#include <unistd.h>

namespace terminal::detail
{
namespace
{
// Identical framing to Windows: bit 31 means another frame follows.
// Ordinary messages use the original four-byte length header.
constexpr std::uint32_t continuation_flag = 0x80000000u;
constexpr std::uint32_t length_mask = ~continuation_flag;
constexpr std::size_t max_frame_bytes = 16 * 1024 * 1024;
constexpr std::size_t max_message_bytes = 256 * 1024 * 1024;

[[noreturn]] void os_error(const char* operation)
{
    throw std::system_error(errno, std::generic_category(), operation);
}
void exact_read(int fd, char* data, std::size_t size)
{
    while (size)
    {
        const ssize_t count = ::read(fd, data, size);
        if (count < 0 && errno == EINTR)
            continue;
        if (count < 0)
            os_error("read(terminal IPC)");
        if (count == 0)
            throw std::runtime_error("terminal IPC closed before complete frame");
        data += count;
        size -= static_cast<std::size_t>(count);
    }
}
void exact_write(int fd, const char* data, std::size_t size)
{
    while (size)
    {
        const ssize_t count = ::send(fd, data, size, MSG_NOSIGNAL);
        if (count < 0 && errno == EINTR)
            continue;
        if (count < 0)
            os_error("send(terminal IPC)");
        if (count == 0)
            throw std::runtime_error("terminal IPC write returned zero bytes");
        data += count;
        size -= static_cast<std::size_t>(count);
    }
}
} // namespace
nlohmann::json receive_frame(int fd)
{
    std::string data;
    bool continued = false;
    do
    {
        std::uint8_t header[4]{};
        exact_read(fd, reinterpret_cast<char*>(header), 4);
        const std::uint32_t encoded = std::uint32_t(header[0]) | std::uint32_t(header[1]) << 8 |
                                      std::uint32_t(header[2]) << 16 | std::uint32_t(header[3]) << 24;
        const std::size_t size = encoded & length_mask;
        continued = (encoded & continuation_flag) != 0;
        if (size > max_frame_bytes)
            throw std::runtime_error("terminal IPC frame exceeds 16 MiB");
        if (!size || (continued && size != max_frame_bytes))
            throw std::runtime_error("terminal IPC invalid continuation frame length");
        if (size > max_message_bytes - data.size())
            throw std::runtime_error("terminal IPC message exceeds 256 MiB");
        const auto offset = data.size();
        data.resize(offset + size);
        exact_read(fd, data.data() + offset, size);
    } while (continued);
    return nlohmann::json::parse(data);
}
void send_frame(int fd, const nlohmann::json& message)
{
    const std::string data = message.dump();
    if (data.size() > max_message_bytes)
        throw std::invalid_argument("terminal IPC message exceeds 256 MiB");
    for (std::size_t offset = 0; offset < data.size();)
    {
        const auto size = (std::min)(max_frame_bytes, data.size() - offset);
        const bool continued = offset + size < data.size();
        const auto n = static_cast<std::uint32_t>(size) | (continued ? continuation_flag : 0u);
        const char header[4]{char(n), char(n >> 8), char(n >> 16), char(n >> 24)};
        exact_write(fd, header, 4);
        exact_write(fd, data.data() + offset, size);
        offset += size;
    }
}
} // namespace terminal::detail

#else
#error "Terminal supports Windows and Linux only"
#endif
