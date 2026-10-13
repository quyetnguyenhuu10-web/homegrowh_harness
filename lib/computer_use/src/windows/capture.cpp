#include "backend.h"
#include "../error.h"
#include "dpi.h"

#include <Windows.h>
#include <cstdint>
#include <cstring>
#include <limits>
#include <utility>
#include <vector>

namespace computer_use::detail::windows
{
    namespace
    {
        // Only GDI resources created by this operation are owned here.
        struct GdiCapture final
        {
            HDC screen = nullptr;
            HDC memory = nullptr;
            HBITMAP bitmap = nullptr;
            HGDIOBJ original = nullptr;

            ~GdiCapture() noexcept
            {
                if (original && memory) SelectObject(memory, original);
                if (bitmap) DeleteObject(bitmap);
                if (memory) DeleteDC(memory);
                if (screen) ReleaseDC(nullptr, screen);
            }
        };

        Error failure(const char* api)
        {
            return os_error("capture_region", api, GetLastError(), "win32");
        }
    }

    Result<Rectangle> desktop_bounds()
    {
        PhysicalDpi awareness("desktop_bounds");
        Rectangle result{GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN)};
        if (result.width <= 0 || result.height <= 0)
            return Result<Rectangle>::failure(error("desktop_bounds", "system_error",
                "Virtual desktop is not available", {{"api", "GetSystemMetrics"},
                    {"width", result.width}, {"height", result.height}}));
        return Result<Rectangle>::success(result);
    }

    Result<Capture> capture_region(Rectangle rectangle)
    {
        PhysicalDpi awareness("capture_region");
        const auto screen = desktop_bounds();
        if (!screen)
            return Result<Capture>::failure(Error{"computer_use", "capture_region",
                "dependency_error", "Cannot determine capture bounds", {}, {*screen.error}});

        constexpr std::int64_t max_pixels = 16LL * 1024 * 1024;
        const std::int64_t x_end = static_cast<std::int64_t>(rectangle.x) + rectangle.width;
        const std::int64_t y_end = static_cast<std::int64_t>(rectangle.y) + rectangle.height;
        if (rectangle.width <= 0 || rectangle.height <= 0
            || static_cast<std::int64_t>(rectangle.width) * rectangle.height > max_pixels
            || rectangle.x < screen.value->x || rectangle.y < screen.value->y
            || x_end > static_cast<std::int64_t>(screen.value->x) + screen.value->width
            || y_end > static_cast<std::int64_t>(screen.value->y) + screen.value->height)
            return Result<Capture>::failure(error("capture_region", "validation_error",
                "Capture rectangle is invalid, outside desktop or exceeds 16M pixels",
                {{"x", rectangle.x}, {"y", rectangle.y}, {"width", rectangle.width},
                    {"height", rectangle.height}}));

        GdiCapture gdi;
        SetLastError(ERROR_SUCCESS);
        gdi.screen = GetDC(nullptr);
        if (!gdi.screen) return Result<Capture>::failure(failure("GetDC"));
        SetLastError(ERROR_SUCCESS);
        gdi.memory = CreateCompatibleDC(gdi.screen);
        if (!gdi.memory) return Result<Capture>::failure(failure("CreateCompatibleDC"));

        BITMAPINFO info{};
        info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
        info.bmiHeader.biWidth = rectangle.width;
        info.bmiHeader.biHeight = -rectangle.height; // Top-down BGRA.
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB;
        void* pixels = nullptr;
        SetLastError(ERROR_SUCCESS);
        gdi.bitmap = CreateDIBSection(gdi.screen, &info, DIB_RGB_COLORS, &pixels, nullptr, 0);
        if (!gdi.bitmap || !pixels) return Result<Capture>::failure(failure("CreateDIBSection"));
        SetLastError(ERROR_SUCCESS);
        gdi.original = SelectObject(gdi.memory, gdi.bitmap);
        if (!gdi.original || gdi.original == HGDI_ERROR)
        {
            gdi.original = nullptr;
            return Result<Capture>::failure(failure("SelectObject"));
        }
        SetLastError(ERROR_SUCCESS);
        if (!BitBlt(gdi.memory, 0, 0, rectangle.width, rectangle.height, gdi.screen,
            rectangle.x, rectangle.y, SRCCOPY | CAPTUREBLT))
            return Result<Capture>::failure(failure("BitBlt"));

        const auto pixel_bytes = static_cast<std::size_t>(rectangle.width)
            * static_cast<std::size_t>(rectangle.height) * 4;
        BITMAPFILEHEADER file{};
        file.bfType = 0x4d42; // "BM"
        file.bfOffBits = sizeof(BITMAPFILEHEADER) + sizeof(BITMAPINFOHEADER);
        file.bfSize = static_cast<DWORD>(file.bfOffBits + pixel_bytes);
        info.bmiHeader.biSizeImage = static_cast<DWORD>(pixel_bytes);
        Capture result;
        result.width = static_cast<std::uint32_t>(rectangle.width);
        result.height = static_cast<std::uint32_t>(rectangle.height);
        result.bmp.resize(file.bfSize);
        std::memcpy(result.bmp.data(), &file, sizeof(file));
        std::memcpy(result.bmp.data() + sizeof(file), &info.bmiHeader, sizeof(info.bmiHeader));
        std::memcpy(result.bmp.data() + file.bfOffBits, pixels, pixel_bytes);
        return Result<Capture>::success(std::move(result));
    }
}
