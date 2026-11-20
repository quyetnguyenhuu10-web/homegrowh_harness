#include "transport_write.h"
#include <array>
#include <cerrno>
namespace message_hub::detail::linux_transport
{
Status transport_write(Transport& conn, const Frame& frame)
{
    auto encoded = encode_frame(frame);
    if (!encoded.ok())
        return Status::failure(*encoded.error);
    const auto& body = *encoded.value;
    std::uint32_t size = static_cast<std::uint32_t>(body.size());
    const std::array<unsigned char, 4> header{
        static_cast<unsigned char>(size), static_cast<unsigned char>(size >> 8),
        static_cast<unsigned char>(size >> 16), static_cast<unsigned char>(size >> 24)};
    std::lock_guard guard(conn.write_mutex);
    auto exact = [&](const char* p, std::size_t remaining) -> std::optional<Error>
    {
        while (remaining)
        {
            auto bytes = ::send(conn.native, p, remaining, MSG_NOSIGNAL);
            if (bytes < 0)
            {
                if (errno == EINTR)
                    continue;
                return system_failure("write_frame", "send", errno);
            }
            const auto written = static_cast<std::size_t>(bytes);
            if (!written)
                return failure("write_frame", "connection_closed", "Peer stopped receiving");
            remaining -= written;
            p += written;
        }
        return std::nullopt;
    };
    if (auto e = exact(reinterpret_cast<const char*>(header.data()), header.size()))
        return Status::failure(std::move(*e));
    if (auto e = exact(reinterpret_cast<const char*>(body.data()), body.size()))
        return Status::failure(std::move(*e));
    return Status::success(true);
}
} // namespace message_hub::detail::linux_transport
