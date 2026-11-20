#include "native_read.h"
#include "../error.shared_leaf.h"

#define NOMINMAX
#include <Windows.h>
#include <system_error>
#include <utility>

namespace file_lock::detail::windows
{
    namespace
    {
        Error win_error(const char* api, DWORD code, const std::string& path)
        {
            return system_error("read", api, static_cast<int>(code),
                std::error_code(static_cast<int>(code), std::system_category()).message(), path, "system");
        }
    }

    Result<std::string> native_read(NativeHandle& file)
    {
        LARGE_INTEGER zero{};
        if (!SetFilePointerEx(static_cast<HANDLE>(file.handle), zero, nullptr, FILE_BEGIN))
            return Result<std::string>::failure(win_error("SetFilePointerEx", GetLastError(), file.path));
        std::string output;
        char buffer[65536];
        for (;;)
        {
            DWORD read = 0;
            if (!ReadFile(static_cast<HANDLE>(file.handle), buffer, sizeof(buffer), &read, nullptr))
                return Result<std::string>::failure(win_error("ReadFile", GetLastError(), file.path));
            if (read == 0) break;
            output.append(buffer, read);
        }
        return Result<std::string>::success(std::move(output));
    }
}
