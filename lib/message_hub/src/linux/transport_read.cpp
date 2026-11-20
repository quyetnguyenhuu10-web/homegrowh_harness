#include "transport_read.h"
#include <array>
#include <cerrno>
namespace message_hub::detail::linux_transport
{
Result<Frame> transport_read(Transport& conn)
{
    auto exact = [&](char* p, std::size_t remaining) -> std::optional<Error>
    {
        while (remaining)
        {
            auto bytes = ::recv(conn.native, p, remaining, 0);
            if (bytes < 0)
            {
                if (errno == EINTR)
                    continue;
                return system_failure("read_frame", "recv", errno);
            }
            const auto read = static_cast<std::size_t>(bytes);
            if (!read)
                return failure("read_frame", "connection_closed", "Peer closed the stream");
            remaining -= read;
            p += read;
        }
        return std::nullopt;
    };
    std::array<unsigned char, 4> header{};
    if (auto e = exact(reinterpret_cast<char*>(header.data()), header.size()))
        return Result<Frame>::failure(std::move(*e));
    std::uint32_t size = std::uint32_t(header[0]) | (std::uint32_t(header[1]) << 8) |
                         (std::uint32_t(header[2]) << 16) | (std::uint32_t(header[3]) << 24);
    if (size == 0 || size > max_frame_bytes)
        return Result<Frame>::failure(failure("read_frame", "protocol_error", "Frame size exceeds limit"));
    Bytes body(size);
    if (auto e = exact(reinterpret_cast<char*>(body.data()), body.size()))
        return Result<Frame>::failure(std::move(*e));
    return decode_frame(body);
}
} // namespace message_hub::detail::linux_transport
