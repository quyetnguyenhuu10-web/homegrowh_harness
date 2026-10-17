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
        constexpr std::size_t max_frame_bytes = 16 * 1024 * 1024;

        [[noreturn]] void os_error(const char* operation)
        {
            throw std::system_error(static_cast<int>(GetLastError()), std::system_category(), operation);
        }
        void exact_read(HANDLE handle, char* data, std::size_t size)
        {
            while (size)
            {
                DWORD count = 0;
                if (!ReadFile(handle, data, static_cast<DWORD>((std::min)(size, std::size_t(65536))), &count, nullptr))
                    os_error("ReadFile(terminal IPC)");
                if (count == 0) throw std::runtime_error("terminal IPC closed before complete frame");
                data += count; size -= count;
            }
        }
        void exact_write(HANDLE handle, const char* data, std::size_t size)
        {
            while (size)
            {
                DWORD count = 0;
                if (!WriteFile(handle, data, static_cast<DWORD>((std::min)(size, std::size_t(65536))), &count, nullptr))
                    os_error("WriteFile(terminal IPC)");
                if (count == 0) throw std::runtime_error("terminal IPC write returned zero bytes");
                data += count; size -= count;
            }
        }
    }
    nlohmann::json receive_frame(HANDLE handle)
    {
        std::array<std::uint8_t, 4> header{};
        exact_read(handle, reinterpret_cast<char*>(header.data()), header.size());
        const std::uint32_t size = std::uint32_t(header[0]) | (std::uint32_t(header[1]) << 8)
            | (std::uint32_t(header[2]) << 16) | (std::uint32_t(header[3]) << 24);
        if (size > max_frame_bytes) throw std::runtime_error("terminal IPC frame exceeds 16 MiB");
        std::string data(size, '\0');
        exact_read(handle, data.data(), data.size());
        return nlohmann::json::parse(data);
    }
    void send_frame(HANDLE handle, const nlohmann::json& message)
    {
        const std::string data = message.dump();
        if (data.size() > max_frame_bytes) throw std::invalid_argument("terminal IPC frame exceeds 16 MiB");
        const std::uint32_t n = static_cast<std::uint32_t>(data.size());
        const std::array<char, 4> header{char(n), char(n >> 8), char(n >> 16), char(n >> 24)};
        exact_write(handle, header.data(), header.size());
        exact_write(handle, data.data(), data.size());
    }
}
