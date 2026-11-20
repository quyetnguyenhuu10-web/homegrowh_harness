#include "transport_write.h"
#include <cstdint>
#include <string>

namespace message_hub::detail::windows
{
Status transport_write(Transport& conn, const Frame& frame)
{
    auto encoded = encode_frame(frame);
    if (!encoded.ok())
        return Status::failure(*encoded.error);
    const auto size = static_cast<std::uint32_t>(encoded.value->size());
    Bytes bytes{static_cast<std::uint8_t>(size), static_cast<std::uint8_t>(size >> 8),
                static_cast<std::uint8_t>(size >> 16), static_cast<std::uint8_t>(size >> 24)};
    bytes.insert(bytes.end(), encoded.value->begin(), encoded.value->end());

    // A single frame write prevents other calls on this connection from
    // interleaving frame headers and bodies.
    std::lock_guard guard(conn.write_mutex);
    const char* cursor = reinterpret_cast<const char*>(bytes.data());
    std::size_t left = bytes.size();
    while (left)
    {
        HANDLE event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (!event)
            return Status::failure(system_failure("write_frame", "CreateEventW", GetLastError()));
        OVERLAPPED overlapped{};
        overlapped.hEvent = event;
        DWORD written = 0;
        BOOL ok = WriteFile(conn.native, cursor, static_cast<DWORD>(left), &written, &overlapped);
        DWORD code = ok ? ERROR_SUCCESS : GetLastError();
        if (!ok && code == ERROR_IO_PENDING)
        {
            ok = GetOverlappedResult(conn.native, &overlapped, &written, TRUE);
            if (!ok)
                code = GetLastError();
        }
        CloseHandle(event);
        if (!ok)
            return Status::failure(system_failure("write_frame", "WriteFile", code));
        if (!written)
            return Status::failure(failure("write_frame", "connection_closed", "Peer stopped receiving"));
        left -= written;
        cursor += written;
    }
    return Status::success(true);
}
} // namespace message_hub::detail::windows
