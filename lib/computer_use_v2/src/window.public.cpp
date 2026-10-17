#include <computer_use_v2>
#include "session_state.h"

#include "windows/enumerate_windows.h"
#include "windows/window_info.h"
#include <string>
#include <utility>
#include <vector>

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

        Window public_window(const detail::windows::NativeWindow& value)
        {
            return {value.handle, value.process_id, value.title, value.class_name,
                value.visible, value.foreground};
        }

    }

    Result<std::vector<Window>> scan_windows(bool visible_only)
    {
        auto permitted = detail::require_active_session("scan_windows");
        if (!permitted) return Result<std::vector<Window>>::failure(std::move(*permitted.error));
        auto native = detail::windows::enumerate_windows(visible_only);
        if (!native) return Result<std::vector<Window>>::failure(public_error("scan_windows", *native.error));
        std::vector<Window> output;
        output.reserve(native.value->size());
        for (const auto& item : *native.value) output.push_back(public_window(item));
        return Result<std::vector<Window>>::success(std::move(output));
    }

    Result<WindowInfo> get_window(WindowHandle window)
    {
        auto permitted = detail::require_active_session("get_window");
        if (!permitted) return Result<WindowInfo>::failure(std::move(*permitted.error));
        auto native = detail::windows::read_window_info(window);
        if (!native) return Result<WindowInfo>::failure(public_error("get_window", *native.error));

        WindowInfo output;
        output.window = {native.value->handle, native.value->process_id, native.value->title,
            native.value->class_name, native.value->visible, native.value->foreground};
        output.x = native.value->x;
        output.y = native.value->y;
        output.width = native.value->width;
        output.height = native.value->height;
        output.minimized = native.value->minimized;
        output.maximized = native.value->maximized;
        return Result<WindowInfo>::success(std::move(output));
    }
}
