#include "native_close.h"
#include "../error.shared_leaf.h"

#define NOMINMAX
#include <Windows.h>
#include <system_error>

namespace file_lock::detail::windows
{
    OperationResult native_close(NativeHandle& file)
    {
        HANDLE handle = static_cast<HANDLE>(file.handle);
        file.handle = INVALID_HANDLE_VALUE;
        if (!CloseHandle(handle))
        {
            const DWORD code = GetLastError();
            return OperationResult::failure(system_error("close", "CloseHandle",
                static_cast<int>(code),
                std::error_code(static_cast<int>(code), std::system_category()).message(), file.path, "system"));
        }
        return OperationResult::success({});
    }
}
