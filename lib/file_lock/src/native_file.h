#pragma once

#include <file_lock>

#include <cstdint>
#include <memory>

namespace file_lock::detail
{
    class NativeFile final
    {
    public:
        static Result<std::unique_ptr<NativeFile>> open(const std::string& path);
        ~NativeFile() noexcept;
        NativeFile(const NativeFile&) = delete;
        NativeFile& operator=(const NativeFile&) = delete;

        Result<std::string> read();
        OperationResult write(std::string_view bytes);
        OperationResult close();

    private:
#if defined(_WIN32)
        explicit NativeFile(void* handle, std::string path) noexcept;
        void* handle_;
#else
        explicit NativeFile(int fd, std::string path) noexcept;
        int fd_;
#endif
        std::string path_;
    };
}
