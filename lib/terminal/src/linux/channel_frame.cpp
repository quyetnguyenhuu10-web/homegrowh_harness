#include "channel_frame.h"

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
        constexpr std::size_t max_frame_bytes = 16 * 1024 * 1024;

        [[noreturn]] void os_error(const char* operation)
        {
            throw std::system_error(errno, std::generic_category(), operation);
        }
        void exact_read(int fd, char* data, std::size_t size)
        {
            while (size)
            {
                const ssize_t count = ::read(fd, data, size);
                if (count < 0 && errno == EINTR) continue;
                if (count < 0) os_error("read(terminal IPC)");
                if (count == 0) throw std::runtime_error("terminal IPC closed before complete frame");
                data += count; size -= static_cast<std::size_t>(count);
            }
        }
        void exact_write(int fd, const char* data, std::size_t size)
        {
            while (size)
            {
                const ssize_t count = ::send(fd, data, size, MSG_NOSIGNAL);
                if (count < 0 && errno == EINTR) continue;
                if (count < 0) os_error("send(terminal IPC)");
                if (count == 0) throw std::runtime_error("terminal IPC write returned zero bytes");
                data += count; size -= static_cast<std::size_t>(count);
            }
        }
    }
    nlohmann::json receive_frame(int fd)
    {
        std::uint8_t header[4]{};
        exact_read(fd, reinterpret_cast<char*>(header), 4);
        const std::uint32_t count = std::uint32_t(header[0]) | std::uint32_t(header[1]) << 8
            | std::uint32_t(header[2]) << 16 | std::uint32_t(header[3]) << 24;
        if (count > max_frame_bytes) throw std::runtime_error("terminal IPC frame exceeds 16 MiB");
        std::string data(count, '\0');
        exact_read(fd, data.data(), data.size());
        return nlohmann::json::parse(data);
    }
    void send_frame(int fd, const nlohmann::json& message)
    {
        const std::string data = message.dump();
        if (data.size() > max_frame_bytes) throw std::invalid_argument("terminal IPC frame exceeds 16 MiB");
        const std::uint32_t n = static_cast<std::uint32_t>(data.size());
        const char header[4]{char(n), char(n >> 8), char(n >> 16), char(n >> 24)};
        exact_write(fd, header, 4);
        exact_write(fd, data.data(), data.size());
    }
}
