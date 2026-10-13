#include "backend.h"
#include "utf.h"
#include "dpi.h"

#include <Windows.h>
#include <algorithm>
#include <cstdint>
#include <cstring>
#include <limits>
#include <utility>
#include <vector>

namespace computer_use::detail::windows
{
    namespace
    {
        Result<HWND> checked_window(WindowHandle handle, std::string_view operation)
        {
            const HWND hwnd = reinterpret_cast<HWND>(static_cast<std::uintptr_t>(handle));
            if (handle == 0 || !IsWindow(hwnd))
                return Result<HWND>::failure(error(operation, "not_found", "HWND is not a live window",
                    {{"window", handle}}));
            return Result<HWND>::success(hwnd);
        }

        struct Bitmap final
        {
            HDC source = nullptr;
            HDC compatible = nullptr;
            HBITMAP image = nullptr;
            HGDIOBJ previous = nullptr;

            ~Bitmap() noexcept
            {
                if (previous && compatible) SelectObject(compatible, previous);
                if (image) DeleteObject(image);
                if (compatible) DeleteDC(compatible);
                if (source) ReleaseDC(nullptr, source);
            }
        };

        Result<Window> describe_window(WindowHandle handle)
        {
            auto checked = checked_window(handle, "get_window");
            if (!checked) return Result<Window>::failure(std::move(*checked.error));
            const HWND hwnd = *checked.value;
            DWORD pid = 0;
            SetLastError(ERROR_SUCCESS);
            if (GetWindowThreadProcessId(hwnd, &pid) == 0)
                return Result<Window>::failure(os_error("get_window", "GetWindowThreadProcessId", GetLastError(), "win32"));
            SetLastError(ERROR_SUCCESS);
            const int title_length = GetWindowTextLengthW(hwnd);
            if (title_length == 0 && GetLastError() != ERROR_SUCCESS)
                return Result<Window>::failure(os_error("get_window", "GetWindowTextLengthW", GetLastError(), "win32"));
            std::wstring caption(static_cast<std::size_t>(title_length) + 1, L'\0');
            SetLastError(ERROR_SUCCESS);
            const int copied = GetWindowTextW(hwnd, caption.data(), static_cast<int>(caption.size()));
            if (copied == 0 && title_length != 0 && GetLastError() != ERROR_SUCCESS)
                return Result<Window>::failure(os_error("get_window", "GetWindowTextW", GetLastError(), "win32"));
            caption.resize(static_cast<std::size_t>(copied));
            wchar_t cls[512]{};
            SetLastError(ERROR_SUCCESS);
            const int length = GetClassNameW(hwnd, cls, 512);
            if (length == 0)
                return Result<Window>::failure(os_error("get_window", "GetClassNameW", GetLastError(), "win32"));
            Window result{handle, pid, utf8(caption, "get_window"),
                utf8({cls, static_cast<std::size_t>(length)}, "get_window"),
                IsWindowVisible(hwnd) != FALSE};
            return Result<Window>::success(std::move(result));
        }
    }

    Result<Window> get_window(WindowHandle handle)
    {
        return describe_window(handle);
    }

    Result<std::vector<Window>> list_app_windows(std::uint32_t pid, bool visible_only)
    {
        if (pid == 0)
            return Result<std::vector<Window>>::failure(error("list_app_windows", "validation_error", "PID must be nonzero"));
        auto all = list_windows(visible_only);
        if (!all) return Result<std::vector<Window>>::failure(std::move(*all.error));
        std::vector<Window> selected;
        for (auto& window : *all.value)
            if (window.process_id == pid) selected.push_back(std::move(window));
        return Result<std::vector<Window>>::success(std::move(selected));
    }

    Result<Rectangle> window_bounds(WindowHandle handle)
    {
        PhysicalDpi awareness("window_bounds");
        auto checked = checked_window(handle, "window_bounds");
        if (!checked) return Result<Rectangle>::failure(std::move(*checked.error));
        RECT rect{};
        SetLastError(ERROR_SUCCESS);
        if (!GetWindowRect(*checked.value, &rect))
            return Result<Rectangle>::failure(os_error("window_bounds", "GetWindowRect", GetLastError(), "win32"));
        const std::int64_t width = static_cast<std::int64_t>(rect.right) - rect.left;
        const std::int64_t height = static_cast<std::int64_t>(rect.bottom) - rect.top;
        if (width <= 0 || height <= 0 || width > INT32_MAX || height > INT32_MAX)
            return Result<Rectangle>::failure(error("window_bounds", "unsupported_operation",
                "Window has no positive representable bounds", {{"window", handle},
                    {"left", rect.left}, {"top", rect.top}, {"right", rect.right}, {"bottom", rect.bottom}}));
        return Result<Rectangle>::success({rect.left, rect.top, static_cast<int>(width), static_cast<int>(height)});
    }

    OperationResult activate_window(WindowHandle handle)
    {
        auto checked = checked_window(handle, "activate_window");
        if (!checked) return OperationResult::failure(std::move(*checked.error));
        const HWND hwnd = *checked.value;
        if (IsIconic(hwnd))
        {
            SetLastError(ERROR_SUCCESS);
            if (!ShowWindow(hwnd, SW_RESTORE) && !IsWindowVisible(hwnd))
                return OperationResult::failure(error("activate_window", "system_error",
                    "ShowWindow(SW_RESTORE) did not reveal minimized window",
                    {{"api", "ShowWindow"}, {"window", handle}, {"code", GetLastError()}, {"category", "win32"}}));
        }
        SetLastError(ERROR_SUCCESS);
        const HWND previous = SetForegroundWindow(hwnd) ? GetForegroundWindow() : nullptr;
        // Windows may legally deny foreground activation; report rather than bypass.
        if (previous != hwnd && GetForegroundWindow() != hwnd)
            return OperationResult::failure(error("activate_window", "access_denied",
                "Windows denied foreground activation",
                {{"api", "SetForegroundWindow"}, {"window", handle},
                    {"code", GetLastError()}, {"category", "win32"}}));
        return OperationResult::success(std::monostate{});
    }

    Result<Capture> capture_window(WindowHandle handle)
    {
        PhysicalDpi awareness("capture_window");
        auto checked = checked_window(handle, "capture_window");
        if (!checked) return Result<Capture>::failure(std::move(*checked.error));
        const auto bounds = window_bounds(handle);
        if (!bounds) return Result<Capture>::failure(Error{"computer_use", "capture_window", "dependency_error",
            "Cannot read target window bounds", {}, {*bounds.error}});

        constexpr std::int64_t max_pixels = 16LL * 1024 * 1024;
        const auto width = bounds.value->width;
        const auto height = bounds.value->height;
        if (static_cast<std::int64_t>(width) * height > max_pixels)
            return Result<Capture>::failure(error("capture_window", "validation_error",
                "Window screenshot exceeds 16M pixels", {{"width", width}, {"height", height}}));

        Bitmap gdi;
        SetLastError(ERROR_SUCCESS);
        gdi.source = GetDC(nullptr);
        if (!gdi.source)
            return Result<Capture>::failure(os_error("capture_window", "GetDC", GetLastError(), "win32"));
        SetLastError(ERROR_SUCCESS);
        gdi.compatible = CreateCompatibleDC(gdi.source);
        if (!gdi.compatible)
            return Result<Capture>::failure(os_error("capture_window", "CreateCompatibleDC", GetLastError(), "win32"));
        BITMAPINFO info{};
        info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
        info.bmiHeader.biWidth = width;
        info.bmiHeader.biHeight = -height;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB;
        void* pixels = nullptr;
        SetLastError(ERROR_SUCCESS);
        gdi.image = CreateDIBSection(gdi.source, &info, DIB_RGB_COLORS, &pixels, nullptr, 0);
        if (!gdi.image || !pixels)
            return Result<Capture>::failure(os_error("capture_window", "CreateDIBSection", GetLastError(), "win32"));
        SetLastError(ERROR_SUCCESS);
        gdi.previous = SelectObject(gdi.compatible, gdi.image);
        if (!gdi.previous || gdi.previous == HGDI_ERROR)
        {
            gdi.previous = nullptr;
            return Result<Capture>::failure(os_error("capture_window", "SelectObject", GetLastError(), "win32"));
        }
        SetLastError(ERROR_SUCCESS);
        if (!PrintWindow(*checked.value, gdi.compatible, 0))
            return Result<Capture>::failure(os_error("capture_window", "PrintWindow", GetLastError(), "win32"));

        const std::size_t bytes = static_cast<std::size_t>(width) * height * 4;
        BITMAPFILEHEADER file{};
        file.bfType = 0x4d42;
        file.bfOffBits = sizeof(BITMAPFILEHEADER) + sizeof(BITMAPINFOHEADER);
        file.bfSize = static_cast<DWORD>(file.bfOffBits + bytes);
        info.bmiHeader.biSizeImage = static_cast<DWORD>(bytes);
        Capture result;
        result.width = static_cast<std::uint32_t>(width);
        result.height = static_cast<std::uint32_t>(height);
        result.bmp.resize(file.bfSize);
        std::memcpy(result.bmp.data(), &file, sizeof(file));
        std::memcpy(result.bmp.data() + sizeof(file), &info.bmiHeader, sizeof(info.bmiHeader));
        std::memcpy(result.bmp.data() + file.bfOffBits, pixels, bytes);
        return Result<Capture>::success(std::move(result));
    }
}
