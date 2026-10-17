#include "native_terminal_frame.h"
#include "error/error.shared_leaf.h"
#include <algorithm>

namespace account_sandbox::detail
{
        void write_all(HANDLE destination, const void* bytes, std::size_t length)
        {
            const auto* cursor = static_cast<const char*>(bytes);
            while (length) {
                const DWORD chunk = static_cast<DWORD>((std::min)(length, std::size_t(65536)));
                DWORD written = 0;
                if (!WriteFile(destination, cursor, chunk, &written, nullptr)) fail("WriteFile(native launcher pipe)");
                if (!written) invalid("Native launcher pipe made no write progress");
                cursor += written;
                length -= written;
            }
        }

        void read_all(HANDLE source, void* bytes, std::size_t length,
            const char* operation)
        {
            auto* cursor = static_cast<char*>(bytes);
            while (length) {
                DWORD transferred = 0;
                if (!ReadFile(source, cursor, static_cast<DWORD>((std::min)(length, std::size_t(65536))),
                    &transferred, nullptr)) fail(operation);
                if (!transferred) invalid("Truncated native launcher request");
                cursor += transferred;
                length -= transferred;
            }
        }

        void send_frame(HANDLE pipe, const std::string& data, std::uint32_t limit)
        {
            if (data.size() > limit) invalid("Native launcher frame exceeds size limit");
            const auto size = static_cast<std::uint32_t>(data.size());
            write_all(pipe, &size, sizeof(size));
            write_all(pipe, data.data(), data.size());
        }

        std::string receive_frame(HANDLE pipe, std::uint32_t limit)
        {
            std::uint32_t size = 0;
            read_all(pipe, &size, sizeof(size));
            if (!size || size > limit) invalid("Invalid native launcher frame length");
            std::string data(size, '\0');
            read_all(pipe, data.data(), data.size());
            return data;
        }

}
