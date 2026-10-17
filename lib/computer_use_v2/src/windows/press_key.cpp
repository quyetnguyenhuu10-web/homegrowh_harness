#include "press_key.h"
#include <Windows.h>
namespace computer_use_v2::detail::windows
{
    NativeOperationResult press_virtual_key(std::uint16_t virtual_key)
    {
        INPUT input[2]{};
        input[0].type = INPUT_KEYBOARD;
        input[0].ki.wVk = virtual_key;
        input[1] = input[0];
        input[1].ki.dwFlags = KEYEVENTF_KEYUP;
        SetLastError(ERROR_SUCCESS);
        if (SendInput(2, input, sizeof(INPUT)) != 2)
            return NativeOperationResult::failure({"press_virtual_key", "system_error",
                "Generating key press failed", "SendInput", "win32", GetLastError()});
        return NativeOperationResult::success(std::monostate{});
    }
}
