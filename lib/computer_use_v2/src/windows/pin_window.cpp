#include "pin_window.h"

#include <Windows.h>

#include <cstdint>

namespace computer_use_v2::detail::windows
{
    namespace
    {
        class InputAttachment final
        {
        public:
            InputAttachment(DWORD caller_thread, DWORD foreground_thread) noexcept
                : caller_thread_(caller_thread), foreground_thread_(foreground_thread)
            {
                if (foreground_thread_ != 0 && foreground_thread_ != caller_thread_)
                {
                    SetLastError(ERROR_SUCCESS);
                    attached_ = AttachThreadInput(caller_thread_, foreground_thread_, TRUE) != FALSE;
                    error_ = attached_ ? ERROR_SUCCESS : GetLastError();
                }
            }

            ~InputAttachment() noexcept
            {
                if (attached_)
                    (void)AttachThreadInput(caller_thread_, foreground_thread_, FALSE);
            }

            InputAttachment(const InputAttachment&) = delete;
            InputAttachment& operator=(const InputAttachment&) = delete;

            [[nodiscard]] bool required() const noexcept
            {
                return foreground_thread_ != 0 && foreground_thread_ != caller_thread_;
            }
            [[nodiscard]] bool attached() const noexcept { return attached_; }
            [[nodiscard]] DWORD error() const noexcept { return error_; }

        private:
            DWORD caller_thread_ = 0;
            DWORD foreground_thread_ = 0;
            bool attached_ = false;
            DWORD error_ = ERROR_SUCCESS;
        };
    }

    NativeOperationResult pin_window(std::uint64_t handle)
    {
        const HWND window = reinterpret_cast<HWND>(static_cast<std::uintptr_t>(handle));
        if (!window || !IsWindow(window))
            return NativeOperationResult::failure({
                "pin_window", "not_found", "Window handle is not valid", "IsWindow", "win32", 0});

        if (IsIconic(window))
        {
            SetLastError(ERROR_SUCCESS);
            (void)ShowWindow(window, SW_RESTORE);
            if (IsIconic(window))
            {
                const DWORD code = GetLastError();
                return NativeOperationResult::failure({"pin_window", "system_error",
                    "ShowWindow(SW_RESTORE) did not restore the target window", "ShowWindow", "win32", code});
            }
        }

        const HWND previous = GetForegroundWindow();
        const DWORD foreground_thread = previous ? GetWindowThreadProcessId(previous, nullptr) : 0;
        const DWORD caller_thread = GetCurrentThreadId();
        InputAttachment attachment(caller_thread, foreground_thread);
        if (attachment.required() && !attachment.attached())
            return NativeOperationResult::failure({"pin_window", "foreground_denied",
                "Could not join the current foreground input queue", "AttachThreadInput", "win32",
                attachment.error()});

        SetLastError(ERROR_SUCCESS);
        (void)SetForegroundWindow(window);
        const DWORD foreground_code = GetLastError();

        SetLastError(ERROR_SUCCESS);
        (void)BringWindowToTop(window);
        const DWORD top_code = GetLastError();

        const HWND foreground = GetForegroundWindow();
        if (!foreground || GetAncestor(foreground, GA_ROOT) != window)
            return NativeOperationResult::failure({"pin_window", "foreground_denied",
                "Target window did not become the foreground root", "SetForegroundWindow", "win32",
                foreground_code != ERROR_SUCCESS ? foreground_code : top_code});

        return NativeOperationResult::success(std::monostate{});
    }
}
