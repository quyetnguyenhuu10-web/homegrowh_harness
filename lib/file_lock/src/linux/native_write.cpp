#include "native_write.h"
#include "../error.shared_leaf.h"

#include <cerrno>
#include <unistd.h>
#include <algorithm>
#include <system_error>

namespace file_lock::detail::linux
{
    namespace
    {
        Error posix_error(const char* api, int code, const std::string& path)
        {
            return system_error("write", api, code,
                std::error_code(code, std::generic_category()).message(), path, "generic");
        }
    }

    OperationResult native_write(NativeHandle& file, std::string_view bytes)
    {
        if (::lseek(file.fd, 0, SEEK_SET) < 0)
            return OperationResult::failure(posix_error("lseek", errno, file.path));
        std::size_t offset = 0;
        while (offset < bytes.size())
        {
            const auto chunk = std::min<std::size_t>(bytes.size() - offset, 65536);
            const ssize_t written = ::write(file.fd, bytes.data() + offset, chunk);
            if (written < 0)
                return OperationResult::failure(posix_error("write", errno, file.path));
            if (written == 0)
                return OperationResult::failure(error("write", "io_error",
                    "write completed with zero bytes", {{"path", file.path}}));
            offset += static_cast<std::size_t>(written);
        }
        if (::ftruncate(file.fd, static_cast<off_t>(bytes.size())) != 0)
            return OperationResult::failure(posix_error("ftruncate", errno, file.path));
        if (::fsync(file.fd) != 0)
            return OperationResult::failure(posix_error("fsync", errno, file.path));
        return OperationResult::success({});
    }
}
