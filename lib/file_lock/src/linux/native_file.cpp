#include "../native_file.h"
#include "../error.h"

#include <cerrno>
#include <fcntl.h>
#include <sys/file.h>
#include <unistd.h>
#include <algorithm>
#include <system_error>

namespace file_lock::detail
{
    namespace
    {
        Error posix_error(std::string_view operation, const char* api, int code, const std::string& path)
        {
            return system_error(operation, api, code,
                std::error_code(code, std::generic_category()).message(), path, "generic");
        }
    }

    NativeFile::NativeFile(int fd, std::string path) noexcept : fd_(fd), path_(std::move(path)) {}
    NativeFile::~NativeFile() noexcept { if (fd_ >= 0) ::close(fd_); }

    Result<std::unique_ptr<NativeFile>> NativeFile::open(const std::string& path)
    {
        const int fd = ::open(path.c_str(), O_RDWR | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
        if (fd < 0) return Result<std::unique_ptr<NativeFile>>::failure(posix_error("open", "open", errno, path));
        if (::flock(fd, LOCK_EX | LOCK_NB) != 0)
        {
            const int code = errno;
            ::close(fd);
            return Result<std::unique_ptr<NativeFile>>::failure(posix_error("open", "flock", code, path));
        }
        return Result<std::unique_ptr<NativeFile>>::success(std::unique_ptr<NativeFile>(new NativeFile(fd, path)));
    }

    Result<std::string> NativeFile::read()
    {
        if (::lseek(fd_, 0, SEEK_SET) < 0)
            return Result<std::string>::failure(posix_error("read", "lseek", errno, path_));
        std::string output;
        char buffer[65536];
        for (;;)
        {
            const ssize_t got = ::read(fd_, buffer, sizeof(buffer));
            if (got == 0) break;
            if (got < 0) return Result<std::string>::failure(posix_error("read", "read", errno, path_));
            output.append(buffer, static_cast<std::size_t>(got));
        }
        return Result<std::string>::success(std::move(output));
    }

    OperationResult NativeFile::write(std::string_view bytes)
    {
        if (::lseek(fd_, 0, SEEK_SET) < 0)
            return OperationResult::failure(posix_error("write", "lseek", errno, path_));
        std::size_t offset = 0;
        while (offset < bytes.size())
        {
            const auto chunk = std::min<std::size_t>(bytes.size() - offset, 65536);
            const ssize_t written = ::write(fd_, bytes.data() + offset, chunk);
            if (written < 0) return OperationResult::failure(posix_error("write", "write", errno, path_));
            if (written == 0) return OperationResult::failure(error("write", "io_error", "write completed with zero bytes", {{"path", path_}}));
            offset += static_cast<std::size_t>(written);
        }
        if (::ftruncate(fd_, static_cast<off_t>(bytes.size())) != 0)
            return OperationResult::failure(posix_error("write", "ftruncate", errno, path_));
        if (::fsync(fd_) != 0)
            return OperationResult::failure(posix_error("write", "fsync", errno, path_));
        return OperationResult::success({});
    }

    OperationResult NativeFile::close()
    {
        const int fd = fd_;
        fd_ = -1;
        if (::close(fd) != 0) return OperationResult::failure(posix_error("close", "close", errno, path_));
        return OperationResult::success({});
    }
}
