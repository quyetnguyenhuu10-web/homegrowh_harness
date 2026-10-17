#include "capture_window.h"

#include <Windows.h>

#include <cstdint>
#include <cstring>
#include <string>
#include <utility>

namespace computer_use_v2::detail::windows
{
    namespace
    {
        constexpr std::uint64_t max_dimension = 8192;
        constexpr std::uint64_t max_pixels = 40'000'000;

        struct DpiContext final
        {
            DPI_AWARENESS_CONTEXT previous = nullptr;
            DWORD error = ERROR_SUCCESS;

            DpiContext() noexcept
            {
                SetLastError(ERROR_SUCCESS);
                previous = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
                error = previous ? ERROR_SUCCESS : GetLastError();
            }

            ~DpiContext() noexcept
            {
                if (previous) (void)SetThreadDpiAwarenessContext(previous);
            }
        };

        struct Bitmap final
        {
            HDC source = nullptr;
            HDC compatible = nullptr;
            HBITMAP image = nullptr;
            HGDIOBJ previous = nullptr;

            ~Bitmap() noexcept
            {
                if (previous && compatible) (void)SelectObject(compatible, previous);
                if (image) (void)DeleteObject(image);
                if (compatible) (void)DeleteDC(compatible);
                if (source) (void)ReleaseDC(nullptr, source);
            }
        };

        NativeError error(const char* api, DWORD code, std::string message,
            std::string type = "system_error", std::string category = "win32")
        {
            return {"capture_window_pixels", std::move(type), std::move(message), api,
                std::move(category), code};
        }

    }

    NativeResult<WindowCapture> capture_window_pixels(std::uint64_t handle)
    {
        DpiContext dpi;
        if (!dpi.previous)
            return NativeResult<WindowCapture>::failure(error(
                "SetThreadDpiAwarenessContext", dpi.error,
                "Enabling physical-pixel DPI awareness failed"));

        const HWND window = reinterpret_cast<HWND>(static_cast<std::uintptr_t>(handle));
        if (!window || !IsWindow(window))
            return NativeResult<WindowCapture>::failure(error(
                "IsWindow", 0, "Window handle is not valid", "not_found", "win32"));
        if (GetAncestor(GetForegroundWindow(), GA_ROOT) != window)
            return NativeResult<WindowCapture>::failure(error(
                "GetForegroundWindow", 0, "Window lost foreground before screen capture",
                "foreground_denied", "win32"));

        RECT bounds{};
        SetLastError(ERROR_SUCCESS);
        if (!GetWindowRect(window, &bounds))
            return NativeResult<WindowCapture>::failure(error(
                "GetWindowRect", GetLastError(), "Reading target window bounds failed"));

        const auto physical_width = static_cast<std::int64_t>(bounds.right) - bounds.left;
        const auto physical_height = static_cast<std::int64_t>(bounds.bottom) - bounds.top;
        if (physical_width <= 0 || physical_height <= 0
            || physical_width > static_cast<std::int64_t>(max_dimension)
            || physical_height > static_cast<std::int64_t>(max_dimension)
            || physical_width * physical_height > static_cast<std::int64_t>(max_pixels))
            return NativeResult<WindowCapture>::failure(error(
                "GetWindowRect", 0, "Window screenshot dimensions exceed supported bounds",
                "validation_error", "validation"));

        const int width = static_cast<int>(physical_width);
        const int height = static_cast<int>(physical_height);

        Bitmap destination;
        SetLastError(ERROR_SUCCESS);
        destination.source = GetDC(nullptr);
        if (!destination.source)
            return NativeResult<WindowCapture>::failure(error(
                "GetDC", GetLastError(), "Creating screenshot source DC failed"));

        SetLastError(ERROR_SUCCESS);
        destination.compatible = CreateCompatibleDC(destination.source);
        if (!destination.compatible)
            return NativeResult<WindowCapture>::failure(error(
                "CreateCompatibleDC", GetLastError(), "Creating screenshot destination DC failed"));

        BITMAPINFO info{};
        info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
        info.bmiHeader.biWidth = width;
        info.bmiHeader.biHeight = -height;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB;

        void* destination_pixels = nullptr;
        SetLastError(ERROR_SUCCESS);
        destination.image = CreateDIBSection(destination.source, &info, DIB_RGB_COLORS,
            &destination_pixels, nullptr, 0);
        if (!destination.image || !destination_pixels)
            return NativeResult<WindowCapture>::failure(error(
                "CreateDIBSection", GetLastError(), "Creating screenshot bitmap failed"));

        SetLastError(ERROR_SUCCESS);
        destination.previous = SelectObject(destination.compatible, destination.image);
        if (!destination.previous || destination.previous == HGDI_ERROR)
        {
            destination.previous = nullptr;
            return NativeResult<WindowCapture>::failure(error(
                "SelectObject", GetLastError(), "Selecting screenshot bitmap failed"));
        }

        // PrintWindow returns TRUE with entirely black images for Chromium,
        // terminal and other GPU-composited windows. This Public screenshot
        // path has already pinned the HWND to the foreground; copy what the
        // compositor actually displays in physical desktop pixels instead.
        // It also removes the target-DPI-dependent PrintWindow scaling path.
        SetLastError(ERROR_SUCCESS);
        if (!BitBlt(destination.compatible, 0, 0, width, height,
                destination.source, bounds.left, bounds.top, SRCCOPY | CAPTUREBLT))
            return NativeResult<WindowCapture>::failure(error(
                "BitBlt", GetLastError(), "Capturing foreground window from screen failed"));

        const auto byte_count = static_cast<std::size_t>(width) * height * 4;
        WindowCapture output;
        output.screen_x = bounds.left;
        output.screen_y = bounds.top;
        output.width = static_cast<std::uint32_t>(width);
        output.height = static_cast<std::uint32_t>(height);
        output.pixels.resize(byte_count);
        std::memcpy(output.pixels.data(), destination_pixels, byte_count);
        return NativeResult<WindowCapture>::success(std::move(output));
    }
}
