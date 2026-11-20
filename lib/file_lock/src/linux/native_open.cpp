#include "native_open.h"
#include "../error.shared_leaf.h"

#include <cerrno>
#include <fcntl.h>
#include <sys/file.h>
#include <unistd.h>
#include <system_error>

namespace file_lock::detail::linux
{
    namespace
    {
        Error posix_error(const char* api, int code, const std::string& path)
        {
            return system_error("open", api, code,
                std::error_code(code, std::generic_category()).message(), path, "generic");
        }
    }

    Result<std::unique_ptr<NativeHandle>> native_open(const std::string& path)
    {
        const int fd = ::open(path.c_str(), O_RDWR | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
        if (fd < 0)
            return Result<std::unique_ptr<NativeHandle>>::failure(posix_error("open", errno, path));
        if (::flock(fd, LOCK_EX | LOCK_NB) != 0)
        {
            const int code = errno;
            ::close(fd);
            return Result<std::unique_ptr<NativeHandle>>::failure(posix_error("flock", code, path));
        }
        return Result<std::unique_ptr<NativeHandle>>::success(
            std::unique_ptr<NativeHandle>(new NativeHandle(fd, path)));
    }
}
