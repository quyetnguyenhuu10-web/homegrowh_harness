#include <computer_use_v2>
#include "../src/windows/capture_window.h"

#include <Windows.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <iostream>

namespace
{
    constexpr wchar_t class_name[] = L"ComputerUseV2ScreenshotFixture";

    LRESULT CALLBACK window_proc(HWND window, UINT message, WPARAM wparam, LPARAM lparam)
    {
        if (message == WM_PAINT || message == WM_PRINTCLIENT)
        {
            PAINTSTRUCT paint{};
            HDC dc = message == WM_PAINT ? BeginPaint(window, &paint) : reinterpret_cast<HDC>(wparam);
            RECT client{};
            GetClientRect(window, &client);
            FillRect(dc, &client, static_cast<HBRUSH>(GetStockObject(WHITE_BRUSH)));
            constexpr wchar_t label[] = L"computer_use_v2 screenshot fixture";
            SetTextColor(dc, RGB(0, 0, 0));
            SetBkMode(dc, TRANSPARENT);
            TextOutW(dc, 24, 24, label, static_cast<int>(std::size(label) - 1));
            if (message == WM_PAINT) EndPaint(window, &paint);
            return 0;
        }
        return DefWindowProcW(window, message, wparam, lparam);
    }

    std::uint32_t big_endian_u32(const std::vector<std::uint8_t>& bytes, std::size_t offset)
    {
        return (static_cast<std::uint32_t>(bytes[offset]) << 24)
            | (static_cast<std::uint32_t>(bytes[offset + 1]) << 16)
            | (static_cast<std::uint32_t>(bytes[offset + 2]) << 8)
            | static_cast<std::uint32_t>(bytes[offset + 3]);
    }
}

int main()
{
    // The screenshot uses PMv2 physical pixels. SetPhysicalCursorPos in a
    // DPI-unaware test process can otherwise scale the requested position.
    const auto previous_dpi = SetThreadDpiAwarenessContext(
        DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    if (!previous_dpi)
    {
        std::cerr << "Could not enable physical-pixel test coordinates\n";
        return 16;
    }
    struct RestoreDpi final
    {
        DPI_AWARENESS_CONTEXT previous;
        ~RestoreDpi() { (void)SetThreadDpiAwarenessContext(previous); }
    } dpi_restore{previous_dpi};

    if (!computer_use_v2::register_session())
    {
        std::cerr << "Could not register Computer Use screenshot test session\n";
        return 13;
    }
    const HINSTANCE instance = GetModuleHandleW(nullptr);
    WNDCLASSEXW cls{};
    cls.cbSize = sizeof(cls);
    cls.hInstance = instance;
    cls.lpfnWndProc = window_proc;
    cls.lpszClassName = class_name;
    cls.hCursor = LoadCursorW(nullptr, MAKEINTRESOURCEW(32512));
    if (!RegisterClassExW(&cls) && GetLastError() != ERROR_CLASS_ALREADY_EXISTS)
    {
        std::cerr << "RegisterClassExW failed\n";
        return 1;
    }

    HWND window = CreateWindowExW(0, class_name, L"Screenshot Fixture",
        WS_OVERLAPPEDWINDOW | WS_VISIBLE, 100, 100, 420, 280,
        nullptr, nullptr, instance, nullptr);
    if (!window)
    {
        std::cerr << "CreateWindowExW failed\n";
        return 2;
    }
    UpdateWindow(window);

    const auto handle = static_cast<computer_use_v2::WindowHandle>(
        reinterpret_cast<std::uintptr_t>(window));
    const auto info = computer_use_v2::get_window(handle);
    if (!info)
    {
        std::cerr << "get_window failed: " << info.error->message << '\n';
        DestroyWindow(window);
        return 3;
    }

    // Keep our own second fixture in front. The screenshot API, not the test
    // caller, must pin the requested (currently background) target window.
    HWND blocker = CreateWindowExW(0, class_name, L"Foreground Screenshot Fixture",
        WS_OVERLAPPEDWINDOW | WS_VISIBLE, 540, 100, 220, 180,
        nullptr, nullptr, instance, nullptr);
    if (!blocker)
    {
        std::cerr << "Could not create foreground fixture\n";
        DestroyWindow(window);
        return 7;
    }
    UpdateWindow(blocker);
    (void)SetForegroundWindow(blocker);
    const bool started_in_background = GetAncestor(GetForegroundWindow(), GA_ROOT) != window;

    POINT previous_cursor{};
    const bool restore_cursor = GetPhysicalCursorPos(&previous_cursor) != FALSE;
    struct RestoreCursor final
    {
        POINT previous;
        bool active;
        ~RestoreCursor() { if (active) (void)SetPhysicalCursorPos(previous.x, previous.y); }
    } cursor_restore{previous_cursor, restore_cursor};
    const auto target_x = info.value->x + info.value->width / 3;
    const auto target_y = info.value->y + info.value->height / 3;
    if (!SetPhysicalCursorPos(target_x, target_y))
    {
        std::cerr << "Could not place fixture cursor\n";
        DestroyWindow(blocker);
        DestroyWindow(window);
        return 14;
    }

    const auto screenshot = computer_use_v2::screenshot_window(handle);
    if (!screenshot)
    {
        // CI/sandbox sessions may prohibit a test process from becoming the
        // foreground owner. Assert the pin error, rather than attributing an
        // environment foreground denial to the screenshot encoder.
        if (started_in_background && screenshot.error->type == "foreground_denied"
            && !screenshot.error->data.empty()
            && screenshot.error->data.front().value("native_operation", "") == "pin_window")
        {
            std::cout << "screenshot_window SKIP: Windows denied fixture foreground; "
                "native pin_window failure propagated\n";
            DestroyWindow(blocker);
            DestroyWindow(window);
            return 0;
        }
        std::cerr << "screenshot_window failed: " << screenshot.error->message << '\n';
        DestroyWindow(blocker);
        DestroyWindow(window);
        return 4;
    }

    if (GetAncestor(GetForegroundWindow(), GA_ROOT) != window)
    {
        std::cerr << "screenshot_window did not pin the requested window before capture\n";
        DestroyWindow(blocker);
        DestroyWindow(window);
        return 9;
    }
    if (!started_in_background)
        std::cout << "screenshot_window NOTE: fixture was already foreground; "
            "background-to-foreground path not verified\n";

    // A valid PNG header/size is insufficient: PrintWindow used to return
    // success while the source bitmap was entirely black. Check real pixels.
    const auto visible = computer_use_v2::detail::windows::capture_window_pixels(handle);
    if (!visible)
    {
        std::cerr << "Capturing fixture pixels failed: " << visible.error->message << '\n';
        DestroyWindow(blocker);
        DestroyWindow(window);
        return 11;
    }
    std::size_t bright_pixels = 0;
    const auto& pixels = visible.value->pixels;
    for (std::size_t position = 0; position < pixels.size(); position += 4)
        if (pixels[position] > 80 || pixels[position + 1] > 80 || pixels[position + 2] > 80)
            ++bright_pixels;
    const auto area = static_cast<std::size_t>(visible.value->width) * visible.value->height;
    if (area == 0 || bright_pixels < area / 10)
    {
        std::cerr << "Screenshot fixture returned black content: " << bright_pixels
                  << "/" << area << " visible pixels\n";
        DestroyWindow(blocker);
        DestroyWindow(window);
        return 12;
    }

    const auto invalid = computer_use_v2::screenshot_window(0);
    if (invalid || invalid.error->operation != "screenshot_window"
        || invalid.error->data.empty()
        || invalid.error->data.front().value("native_operation", "") != "pin_window")
    {
        std::cerr << "invalid window must fail at pin_window before capture\n";
        DestroyWindow(blocker);
        DestroyWindow(window);
        return 10;
    }

    constexpr std::array<std::uint8_t, 8> png_signature{
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a};
    const auto& value = *screenshot.value;
    if (value.mime != "image/png" || value.bytes.size() < 24
        || !std::equal(png_signature.begin(), png_signature.end(), value.bytes.begin()))
    {
        std::cerr << "screenshot is not a PNG\n";
        DestroyWindow(blocker);
        DestroyWindow(window);
        return 5;
    }
    if (value.width != static_cast<std::uint32_t>(info.value->width)
        || value.height != static_cast<std::uint32_t>(info.value->height)
        || big_endian_u32(value.bytes, 16) != value.width
        || big_endian_u32(value.bytes, 20) != value.height)
    {
        std::cerr << "PNG dimensions do not match physical window bounds\n";
        DestroyWindow(blocker);
        DestroyWindow(window);
        return 6;
    }
    const auto& cursor = value.cursor;
    if (!cursor.inside || cursor.image_x < 0 || cursor.image_y < 0
        || cursor.image_x >= value.width || cursor.image_y >= value.height
        || std::abs(static_cast<std::int64_t>(cursor.screen.x) - target_x) > 2
        || std::abs(static_cast<std::int64_t>(cursor.screen.y) - target_y) > 2
        || cursor.image_x != static_cast<std::int64_t>(cursor.screen.x) - info.value->x
        || cursor.image_y != static_cast<std::int64_t>(cursor.screen.y) - info.value->y
        || std::abs(cursor.relative_x - static_cast<double>(cursor.image_x) / value.width) > 1e-9
        || std::abs(cursor.relative_y - static_cast<double>(cursor.image_y) / value.height) > 1e-9)
    {
        std::cerr << "Screenshot cursor metadata does not align with image pixel bounds: "
            << "screen=(" << cursor.screen.x << "," << cursor.screen.y << ")"
            << " target=(" << target_x << "," << target_y << ")"
            << " image=(" << cursor.image_x << "," << cursor.image_y << ")"
            << " expected=(" << cursor.screen.x - info.value->x
            << "," << cursor.screen.y - info.value->y << ")"
            << " bounds=(" << info.value->x << "," << info.value->y << ","
            << value.width << "," << value.height << ")"
            << " normalized=(" << cursor.relative_x << "," << cursor.relative_y << ")"
            << " inside=" << cursor.inside << "\n";
        DestroyWindow(blocker);
        DestroyWindow(window);
        return 15;
    }

    std::cout << "screenshot_window PASS: image/png " << value.width << 'x' << value.height
              << " " << value.bytes.size() << " bytes"
              << " cursor image=(" << cursor.image_x << ',' << cursor.image_y << ")\n";
    DestroyWindow(blocker);
    DestroyWindow(window);
    return 0;
}
