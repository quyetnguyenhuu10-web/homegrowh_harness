#include "double_click.h"
#include <Windows.h>
namespace computer_use_v2::detail::windows
{
    NativeOperationResult double_click()
    {
        INPUT input[4]{};
        for (auto& item : input) item.type = INPUT_MOUSE;
        input[0].mi.dwFlags = MOUSEEVENTF_LEFTDOWN;
        input[1].mi.dwFlags = MOUSEEVENTF_LEFTUP;
        input[2].mi.dwFlags = MOUSEEVENTF_LEFTDOWN;
        input[3].mi.dwFlags = MOUSEEVENTF_LEFTUP;
        SetLastError(ERROR_SUCCESS);
        if (SendInput(4, input, sizeof(INPUT)) != 4)
            return NativeOperationResult::failure({"double_click", "system_error", "Generating double click failed", "SendInput", "win32", GetLastError()});
        return NativeOperationResult::success(std::monostate{});
    }
}
