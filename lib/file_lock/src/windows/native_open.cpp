#include "native_open.h"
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
            return system_error("open", api, static_cast<int>(code),
                std::error_code(static_cast<int>(code), std::system_category()).message(), path, "system");
        }

        Result<std::wstring> widen(const std::string& path)
        {
            const int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path.data(),
                static_cast<int>(path.size()), nullptr, 0);
            if (!length) return Result<std::wstring>::failure(win_error("MultiByteToWideChar", GetLastError(), path));
            std::wstring output(static_cast<std::size_t>(length), L'\0');
            if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path.data(),
                static_cast<int>(path.size()), output.data(), length))
                return Result<std::wstring>::failure(win_error("MultiByteToWideChar", GetLastError(), path));
            return Result<std::wstring>::success(std::move(output));
        }
    }

    Result<std::unique_ptr<NativeHandle>> native_open(const std::string& path)
    {
        auto name = widen(path);
        if (!name) return Result<std::unique_ptr<NativeHandle>>::failure(std::move(*name.error));
        // Readers can observe the file while a second writer is excluded.
        HANDLE handle = CreateFileW(name.value->c_str(), GENERIC_READ | GENERIC_WRITE,
            FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (handle == INVALID_HANDLE_VALUE)
            return Result<std::unique_ptr<NativeHandle>>::failure(win_error("CreateFileW", GetLastError(), path));
        return Result<std::unique_ptr<NativeHandle>>::success(
            std::unique_ptr<NativeHandle>(new NativeHandle(handle, path)));
    }
}
