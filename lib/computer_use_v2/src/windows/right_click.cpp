#include "right_click.h"
#include <Windows.h>
namespace computer_use_v2::detail::windows
{
    NativeOperationResult right_click()
    {
        INPUT input[2]{};
        input[0].type = INPUT_MOUSE; input[0].mi.dwFlags = MOUSEEVENTF_RIGHTDOWN;
        input[1].type = INPUT_MOUSE; input[1].mi.dwFlags = MOUSEEVENTF_RIGHTUP;
        SetLastError(ERROR_SUCCESS);
        if (SendInput(2, input, sizeof(INPUT)) != 2)
            return NativeOperationResult::failure({"right_click", "system_error", "Generating right click failed", "SendInput", "win32", GetLastError()});
        return NativeOperationResult::success(std::monostate{});
    }
}
