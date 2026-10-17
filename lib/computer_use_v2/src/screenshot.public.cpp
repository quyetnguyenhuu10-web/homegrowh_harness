#include <computer_use_v2>
#include "session_state.h"

#include "windows/capture_window.h"
#include "windows/encode_png.h"
#include "windows/pin_window.h"
#include "windows/read_cursor.h"

#include <cstdint>
#include <string>
#include <utility>

namespace computer_use_v2
{
    namespace
    {
        Error public_error(std::string_view operation, const detail::windows::NativeError& native)
        {
            nlohmann::json::array_t data;
            data.push_back({
                {"api", native.api},
                {"category", native.category},
                {"code", native.code},
                {"native_operation", native.operation},
            });
            return {"computer_use_v2", std::string(operation), native.type, native.message,
                std::move(data), {}};
        }
    }

    Result<WindowScreenshot> screenshot_window(WindowHandle window)
    {
        auto permitted = detail::require_active_session("screenshot_window");
        if (!permitted) return Result<WindowScreenshot>::failure(std::move(*permitted.error));
        // Screenshot must observe the requested window after it has actually
        // become foreground. A failed pin is a failure, never a stale capture.
        auto pinned = detail::windows::pin_window(window);
        if (!pinned)
            return Result<WindowScreenshot>::failure(public_error("screenshot_window", *pinned.error));

        auto captured = detail::windows::capture_window_pixels(window);
        if (!captured)
            return Result<WindowScreenshot>::failure(public_error("screenshot_window", *captured.error));

        // Read the physical cursor immediately after BitBlt, before PNG encoding
        // delays the result. Capture and cursor remain independent leaves.
        auto cursor = detail::windows::read_cursor();
        if (!cursor)
            return Result<WindowScreenshot>::failure(public_error("screenshot_window", *cursor.error));

        auto png = detail::windows::encode_png(*captured.value);
        if (!png)
            return Result<WindowScreenshot>::failure(public_error("screenshot_window", *png.error));

        WindowScreenshot output;
        output.width = captured.value->width;
        output.height = captured.value->height;
        output.bytes = std::move(*png.value);
        output.cursor.screen = {cursor.value->screen_x, cursor.value->screen_y};
        output.cursor.image_x = static_cast<std::int64_t>(cursor.value->screen_x)
            - captured.value->screen_x;
        output.cursor.image_y = static_cast<std::int64_t>(cursor.value->screen_y)
            - captured.value->screen_y;
        output.cursor.relative_x = static_cast<double>(output.cursor.image_x) / output.width;
        output.cursor.relative_y = static_cast<double>(output.cursor.image_y) / output.height;
        output.cursor.visible = cursor.value->visible;
        output.cursor.inside = output.cursor.image_x >= 0 && output.cursor.image_y >= 0
            && output.cursor.image_x < output.width && output.cursor.image_y < output.height;
        return Result<WindowScreenshot>::success(std::move(output));
    }
}
