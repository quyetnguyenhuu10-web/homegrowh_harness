#include "../native_file.h"
#include "../error.h"

#define NOMINMAX
#include <Windows.h>

#include <algorithm>
#include <limits>
#include <memory>

namespace file_lock::detail
{
    namespace
    {
        Error win_error(std::string_view op, const char* api, DWORD code, const std::string& path)
        {
            return system_error(op, api, static_cast<int>(code),
                std::error_code(static_cast<int>(code), std::system_category()).message(), path, "system");
        }

        Result<std::wstring> widen(const std::string& path)
        {
            const int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path.data(),
                static_cast<int>(path.size()), nullptr, 0);
            if (!length) return Result<std::wstring>::failure(win_error("open", "MultiByteToWideChar", GetLastError(), path));
            std::wstring output(static_cast<std::size_t>(length), L'\0');
            if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path.data(),
                static_cast<int>(path.size()), output.data(), length))
                return Result<std::wstring>::failure(win_error("open", "MultiByteToWideChar", GetLastError(), path));
            return Result<std::wstring>::success(std::move(output));
        }
    }

    NativeFile::NativeFile(void* handle, std::string path) noexcept : handle_(handle), path_(std::move(path)) {}
    NativeFile::~NativeFile() noexcept
    {
        if (handle_ != INVALID_HANDLE_VALUE) CloseHandle(static_cast<HANDLE>(handle_));
    }

    Result<std::unique_ptr<NativeFile>> NativeFile::open(const std::string& path)
    {
        auto name = widen(path);
        if (!name) return Result<std::unique_ptr<NativeFile>>::failure(std::move(*name.error));
        // Share read-only opens so other processes can observe the current state,
        // but exclude any other writer while this handle is held.
        HANDLE handle = CreateFileW(name.value->c_str(), GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ, nullptr,
            OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (handle == INVALID_HANDLE_VALUE)
            return Result<std::unique_ptr<NativeFile>>::failure(win_error("open", "CreateFileW", GetLastError(), path));
        return Result<std::unique_ptr<NativeFile>>::success(std::unique_ptr<NativeFile>(new NativeFile(handle, path)));
    }

    Result<std::string> NativeFile::read()
    {
        LARGE_INTEGER zero{};
        if (!SetFilePointerEx(static_cast<HANDLE>(handle_), zero, nullptr, FILE_BEGIN))
            return Result<std::string>::failure(win_error("read", "SetFilePointerEx", GetLastError(), path_));
        std::string output;
        char buffer[65536];
        for (;;)
        {
            DWORD read = 0;
            if (!ReadFile(static_cast<HANDLE>(handle_), buffer, sizeof(buffer), &read, nullptr))
                return Result<std::string>::failure(win_error("read", "ReadFile", GetLastError(), path_));
            if (read == 0) break;
            output.append(buffer, read);
        }
        return Result<std::string>::success(std::move(output));
    }

    OperationResult NativeFile::write(std::string_view bytes)
    {
        LARGE_INTEGER zero{};
        if (!SetFilePointerEx(static_cast<HANDLE>(handle_), zero, nullptr, FILE_BEGIN))
            return OperationResult::failure(win_error("write", "SetFilePointerEx", GetLastError(), path_));
        std::size_t offset = 0;
        while (offset < bytes.size())
        {
            const auto chunk = static_cast<DWORD>(std::min<std::size_t>(bytes.size() - offset, 65536));
            DWORD written = 0;
            if (!WriteFile(static_cast<HANDLE>(handle_), bytes.data() + offset, chunk, &written, nullptr))
                return OperationResult::failure(win_error("write", "WriteFile", GetLastError(), path_));
            if (!written) return OperationResult::failure(error("write", "io_error", "WriteFile completed with zero bytes", {{"path", path_}}));
            offset += written;
        }
        if (!SetEndOfFile(static_cast<HANDLE>(handle_)))
            return OperationResult::failure(win_error("write", "SetEndOfFile", GetLastError(), path_));
        if (!FlushFileBuffers(static_cast<HANDLE>(handle_)))
            return OperationResult::failure(win_error("write", "FlushFileBuffers", GetLastError(), path_));
        return OperationResult::success({});
    }

    OperationResult NativeFile::close()
    {
        HANDLE handle = static_cast<HANDLE>(handle_);
        handle_ = INVALID_HANDLE_VALUE;
        if (!CloseHandle(handle)) return OperationResult::failure(win_error("close", "CloseHandle", GetLastError(), path_));
        return OperationResult::success({});
    }
}
