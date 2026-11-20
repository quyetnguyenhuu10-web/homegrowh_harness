#include "native_write.h"
#include "../error.shared_leaf.h"

#define NOMINMAX
#include <Windows.h>
#include <algorithm>
#include <system_error>

namespace file_lock::detail::windows
{
    namespace
    {
        Error win_error(const char* api, DWORD code, const std::string& path)
        {
            return system_error("write", api, static_cast<int>(code),
                std::error_code(static_cast<int>(code), std::system_category()).message(), path, "system");
        }
    }

    OperationResult native_write(NativeHandle& file, std::string_view bytes)
    {
        LARGE_INTEGER zero{};
        if (!SetFilePointerEx(static_cast<HANDLE>(file.handle), zero, nullptr, FILE_BEGIN))
            return OperationResult::failure(win_error("SetFilePointerEx", GetLastError(), file.path));
        std::size_t offset = 0;
        while (offset < bytes.size())
        {
            const auto chunk = static_cast<DWORD>(std::min<std::size_t>(bytes.size() - offset, 65536));
            DWORD written = 0;
            if (!WriteFile(static_cast<HANDLE>(file.handle), bytes.data() + offset, chunk, &written, nullptr))
                return OperationResult::failure(win_error("WriteFile", GetLastError(), file.path));
            if (!written)
                return OperationResult::failure(error("write", "io_error",
                    "WriteFile completed with zero bytes", {{"path", file.path}}));
            offset += written;
        }
        if (!SetEndOfFile(static_cast<HANDLE>(file.handle)))
            return OperationResult::failure(win_error("SetEndOfFile", GetLastError(), file.path));
        if (!FlushFileBuffers(static_cast<HANDLE>(file.handle)))
            return OperationResult::failure(win_error("FlushFileBuffers", GetLastError(), file.path));
        return OperationResult::success({});
    }
}
