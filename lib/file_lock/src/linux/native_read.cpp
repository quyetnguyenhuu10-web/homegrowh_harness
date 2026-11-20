#include "native_read.h"
#include "../error.shared_leaf.h"

#include <cerrno>
#include <unistd.h>
#include <system_error>
#include <utility>

namespace file_lock::detail::linux
{
    namespace
    {
        Error posix_error(const char* api, int code, const std::string& path)
        {
            return system_error("read", api, code,
                std::error_code(code, std::generic_category()).message(), path, "generic");
        }
    }

    Result<std::string> native_read(NativeHandle& file)
    {
        if (::lseek(file.fd, 0, SEEK_SET) < 0)
            return Result<std::string>::failure(posix_error("lseek", errno, file.path));
        std::string output;
        char buffer[65536];
        for (;;)
        {
            const ssize_t got = ::read(file.fd, buffer, sizeof(buffer));
            if (got == 0) break;
            if (got < 0)
                return Result<std::string>::failure(posix_error("read", errno, file.path));
            output.append(buffer, static_cast<std::size_t>(got));
        }
        return Result<std::string>::success(std::move(output));
    }
}
