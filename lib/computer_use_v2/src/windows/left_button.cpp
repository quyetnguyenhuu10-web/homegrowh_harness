#include "left_button.h"
#include <Windows.h>
namespace computer_use_v2::detail::windows
{
    NativeOperationResult set_left_button(bool down)
    {
        INPUT input{};
        input.type = INPUT_MOUSE;
        input.mi.dwFlags = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
        SetLastError(ERROR_SUCCESS);
        if (SendInput(1, &input, sizeof(INPUT)) != 1)
            return NativeOperationResult::failure({"set_left_button", "system_error",
                down ? "Generating left-button down failed" : "Generating left-button up failed",
                "SendInput", "win32", GetLastError()});
        return NativeOperationResult::success(std::monostate{});
    }
}
