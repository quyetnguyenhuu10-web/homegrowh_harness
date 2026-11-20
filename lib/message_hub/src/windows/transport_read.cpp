#include "transport_read.h"
#include <array>
namespace message_hub::detail::windows
{
Result<Frame> transport_read(Transport& conn)
{
    auto exact = [&](char* p, std::size_t remaining) -> std::optional<Error>
    {
        while (remaining)
        {
            HANDLE event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
            if (!event)
                return system_failure("read_frame", "CreateEventW", GetLastError());
            OVERLAPPED overlapped{};
            overlapped.hEvent = event;
            DWORD read = 0;
            BOOL ok = ReadFile(conn.native, p, static_cast<DWORD>(remaining), &read, &overlapped);
            DWORD code = ok ? ERROR_SUCCESS : GetLastError();
            if (!ok && code == ERROR_IO_PENDING)
            {
                ok = GetOverlappedResult(conn.native, &overlapped, &read, TRUE);
                if (!ok)
                    code = GetLastError();
            }
            CloseHandle(event);
            if (!ok)
                return system_failure("read_frame", "ReadFile", code);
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
} // namespace message_hub::detail::windows
