#include "wide.shared_leaf.h"

#include <tool_dispatcher_error.contract.h>
#include <Windows.h>
#include <limits>
#include <system_error>

namespace tool_dispatcher::native
{
std::wstring wide(std::string_view value)
{
    if (value.empty())
        return {};
    if (value.size() > static_cast<std::size_t>((std::numeric_limits<int>::max)()))
        throw ErrorException(Error{"tool_dispatcher",
                                   "encode_argument",
                                   "validation_error",
                                   "UTF-8 input exceeds the Win32 conversion size limit",
                                   {{{"size", value.size()}}},
                                   {}});
    const int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(),
                                         static_cast<int>(value.size()), nullptr, 0);
    if (!size)
    {
        const auto code = GetLastError();
        throw ErrorException(Error{"tool_dispatcher",
                                   "MultiByteToWideChar",
                                   "win32_error",
                                   std::error_code(code, std::system_category()).message(),
                                   {{{"code", code}, {"category", "win32"}}},
                                   {}});
    }
    std::wstring result(size, L'\0');
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()),
                             result.data(), size))
    {
        const auto code = GetLastError();
        throw ErrorException(Error{"tool_dispatcher",
                                   "MultiByteToWideChar",
                                   "win32_error",
                                   std::error_code(code, std::system_category()).message(),
                                   {{{"code", code}, {"category", "win32"}}},
                                   {}});
    }
    return result;
}
} // namespace tool_dispatcher::native
