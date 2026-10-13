#include "backend.h"
#include "utf.h"
#include "dpi.h"

#include <Windows.h>
#include <algorithm>
#include <array>
#include <cctype>
#include <cstdint>
#include <limits>
#include <string>
#include <string_view>
#include <vector>

namespace computer_use::detail::windows
{
    namespace
    {
        struct Desktop
        {
            int x, y, width, height;
        };

        Result<Desktop> desktop(std::string_view operation)
        {
            PhysicalDpi awareness(operation);
            Desktop value{GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN),
                GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN)};
            if (value.width <= 1 || value.height <= 1)
                return Result<Desktop>::failure(error(operation, "system_error",
                    "Virtual desktop has invalid dimensions",
                    {{"api", "GetSystemMetrics"}, {"width", value.width}, {"height", value.height}}));
            return Result<Desktop>::success(value);
        }

        Result<INPUT> position_event(Point point, std::string_view operation)
        {
            auto bounds = desktop(operation);
            if (!bounds) return Result<INPUT>::failure(std::move(*bounds.error));
            const std::int64_t x = static_cast<std::int64_t>(point.x) - bounds.value->x;
            const std::int64_t y = static_cast<std::int64_t>(point.y) - bounds.value->y;
            if (x < 0 || y < 0 || x >= bounds.value->width || y >= bounds.value->height)
                return Result<INPUT>::failure(error(operation, "validation_error",
                    "Point is outside the virtual desktop", {{"x", point.x}, {"y", point.y}}));

            INPUT input{};
            input.type = INPUT_MOUSE;
            input.mi.dx = static_cast<LONG>((x * 65535 + (bounds.value->width - 1) / 2) / (bounds.value->width - 1));
            input.mi.dy = static_cast<LONG>((y * 65535 + (bounds.value->height - 1) / 2) / (bounds.value->height - 1));
            input.mi.dwFlags = MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_MOVE;
            return Result<INPUT>::success(input);
        }

        INPUT mouse_event(DWORD flags, DWORD data = 0)
        {
            INPUT input{};
            input.type = INPUT_MOUSE;
            input.mi.dwFlags = flags;
            input.mi.mouseData = data;
            return input;
        }

        INPUT key_event(WORD vk, DWORD flags = 0)
        {
            INPUT input{};
            input.type = INPUT_KEYBOARD;
            input.ki.wVk = vk;
            switch (vk)
            {
            case VK_INSERT: case VK_DELETE: case VK_HOME: case VK_END:
            case VK_PRIOR: case VK_NEXT: case VK_LEFT: case VK_RIGHT:
            case VK_UP: case VK_DOWN: case VK_LWIN:
                flags |= KEYEVENTF_EXTENDEDKEY;
                break;
            default: break;
            }
            input.ki.dwFlags = flags;
            return input;
        }

        OperationResult inject(std::vector<INPUT>& events, std::string_view operation)
        {
            if (events.empty() || events.size() > std::numeric_limits<UINT>::max())
                return OperationResult::failure(error(operation, "validation_error", "Invalid input event count"));
            SetLastError(ERROR_SUCCESS);
            const UINT sent = SendInput(static_cast<UINT>(events.size()), events.data(), sizeof(INPUT));
            if (sent != events.size())
                return OperationResult::failure(error(operation, "system_error", "SendInput did not inject all events",
                    {{"api", "SendInput"}, {"code", GetLastError()}, {"category", "win32"},
                     {"injected", sent}, {"requested", events.size()}}));
            return OperationResult::success(std::monostate{});
        }

        std::string uppercase(std::string_view value)
        {
            std::string result(value);
            std::transform(result.begin(), result.end(), result.begin(), [](unsigned char c)
            { return static_cast<char>(std::toupper(c)); });
            return result;
        }

        std::optional<WORD> virtual_key(std::string_view raw)
        {
            const auto key = uppercase(raw);
            if (key.size() == 1)
            {
                const char c = key[0];
                if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9'))
                    return static_cast<WORD>(c);
            }
            if (key.size() >= 2 && key[0] == 'F')
            {
                int number = 0;
                for (std::size_t i = 1; i < key.size(); ++i)
                {
                    if (key[i] < '0' || key[i] > '9') { number = -1; break; }
                    number = number * 10 + (key[i] - '0');
                }
                if (number >= 1 && number <= 24)
                    return static_cast<WORD>(VK_F1 + number - 1);
            }
            struct NamedKey { const char* name; WORD vk; };
            constexpr NamedKey named[]{
                {"ENTER", VK_RETURN}, {"RETURN", VK_RETURN}, {"TAB", VK_TAB},
                {"SPACE", VK_SPACE}, {"ESC", VK_ESCAPE}, {"ESCAPE", VK_ESCAPE},
                {"BACKSPACE", VK_BACK}, {"DELETE", VK_DELETE}, {"DEL", VK_DELETE},
                {"INSERT", VK_INSERT}, {"HOME", VK_HOME}, {"END", VK_END},
                {"PAGEUP", VK_PRIOR}, {"PAGEDOWN", VK_NEXT},
                {"LEFT", VK_LEFT}, {"RIGHT", VK_RIGHT}, {"UP", VK_UP}, {"DOWN", VK_DOWN},
                {"CAPSLOCK", VK_CAPITAL}, {"PRINTSCREEN", VK_SNAPSHOT},
                {"CTRL", VK_CONTROL}, {"CONTROL", VK_CONTROL},
                {"SHIFT", VK_SHIFT}, {"ALT", VK_MENU}, {"WIN", VK_LWIN}, {"META", VK_LWIN},
            };
            for (auto& entry : named) if (key == entry.name) return entry.vk;
            return std::nullopt;
        }

        bool is_modifier(WORD vk)
        {
            return vk == VK_CONTROL || vk == VK_SHIFT || vk == VK_MENU || vk == VK_LWIN;
        }

        std::optional<WORD> canonical_modifier(std::string_view raw)
        {
            const auto key = uppercase(raw);
            if (key == "CTRL" || key == "CONTROL") return static_cast<WORD>(VK_CONTROL);
            if (key == "SHIFT") return static_cast<WORD>(VK_SHIFT);
            if (key == "ALT") return static_cast<WORD>(VK_MENU);
            if (key == "WIN" || key == "META") return static_cast<WORD>(VK_LWIN);
            return std::nullopt;
        }
    }

    Result<Point> cursor_position()
    {
        POINT point{};
        SetLastError(ERROR_SUCCESS);
        if (!GetPhysicalCursorPos(&point))
            return Result<Point>::failure(os_error("cursor_position", "GetPhysicalCursorPos", GetLastError(), "win32"));
        return Result<Point>::success(Point{point.x, point.y});
    }

    OperationResult move_mouse(Point point)
    {
        const auto movement = position_event(point, "move_mouse");
        if (!movement) return OperationResult::failure(std::move(*movement.error));
        std::vector<INPUT> events{*movement.value};
        return inject(events, "move_mouse");
    }

    OperationResult mouse_click(Point point, MouseButton button, std::uint32_t click_count)
    {
        if (click_count == 0 || click_count > 3)
            return OperationResult::failure(error("mouse_click", "validation_error", "click_count must be 1..3"));
        DWORD down = 0, up = 0;
        switch (button)
        {
        case MouseButton::left: down = MOUSEEVENTF_LEFTDOWN; up = MOUSEEVENTF_LEFTUP; break;
        case MouseButton::right: down = MOUSEEVENTF_RIGHTDOWN; up = MOUSEEVENTF_RIGHTUP; break;
        case MouseButton::middle: down = MOUSEEVENTF_MIDDLEDOWN; up = MOUSEEVENTF_MIDDLEUP; break;
        default: return OperationResult::failure(error("mouse_click", "validation_error", "Unknown mouse button"));
        }
        auto movement = position_event(point, "mouse_click");
        if (!movement) return OperationResult::failure(std::move(*movement.error));
        std::vector<INPUT> events{*movement.value};
        for (std::uint32_t i = 0; i < click_count; ++i)
        {
            events.push_back(mouse_event(down));
            events.push_back(mouse_event(up));
        }
        return inject(events, "mouse_click");
    }

    OperationResult mouse_drag(Point start, Point end)
    {
        auto a = position_event(start, "mouse_drag");
        if (!a) return OperationResult::failure(std::move(*a.error));
        auto b = position_event(end, "mouse_drag");
        if (!b) return OperationResult::failure(std::move(*b.error));
        std::vector<INPUT> events{*a.value, mouse_event(MOUSEEVENTF_LEFTDOWN),
            *b.value, mouse_event(MOUSEEVENTF_LEFTUP)};
        return inject(events, "mouse_drag");
    }

    OperationResult mouse_scroll(Point point, std::int32_t wheel_delta_x, std::int32_t wheel_delta_y)
    {
        if (wheel_delta_x == 0 && wheel_delta_y == 0)
            return OperationResult::failure(error("mouse_scroll", "validation_error", "At least one wheel delta is required"));
        auto movement = position_event(point, "mouse_scroll");
        if (!movement) return OperationResult::failure(std::move(*movement.error));
        std::vector<INPUT> events{*movement.value};
        if (wheel_delta_x) events.push_back(mouse_event(MOUSEEVENTF_HWHEEL, static_cast<DWORD>(wheel_delta_x)));
        if (wheel_delta_y) events.push_back(mouse_event(MOUSEEVENTF_WHEEL, static_cast<DWORD>(wheel_delta_y)));
        return inject(events, "mouse_scroll");
    }

    OperationResult press_key(std::string_view chord)
    {
        if (chord.empty() || chord.size() > 128)
            return OperationResult::failure(error("press_key", "validation_error", "Key chord must be 1..128 bytes"));
        std::vector<WORD> modifiers;
        std::optional<WORD> key;
        std::size_t offset = 0;
        while (offset < chord.size())
        {
            const auto separator = chord.find('+', offset);
            const auto part = chord.substr(offset, separator == std::string_view::npos
                ? chord.size() - offset : separator - offset);
            if (part.empty())
                return OperationResult::failure(error("press_key", "validation_error", "Key chord contains an empty part"));
            if (auto modifier = canonical_modifier(part))
            {
                if (key || std::find(modifiers.begin(), modifiers.end(), *modifier) != modifiers.end())
                    return OperationResult::failure(error("press_key", "validation_error", "Modifier order or duplication is invalid"));
                modifiers.push_back(*modifier);
            }
            else
            {
                const auto code = virtual_key(part);
                if (!code || key || is_modifier(*code))
                    return OperationResult::failure(error("press_key", "validation_error", "Unsupported key or multiple terminal keys",
                        {{"key", std::string(part)}}));
                key = *code;
            }
            if (separator == std::string_view::npos) break;
            offset = separator + 1;
        }
        if (!key)
            return OperationResult::failure(error("press_key", "validation_error", "Key chord must include a non-modifier key"));
        std::vector<INPUT> events;
        for (WORD vk : modifiers) events.push_back(key_event(vk));
        events.push_back(key_event(*key));
        events.push_back(key_event(*key, KEYEVENTF_KEYUP));
        for (auto it = modifiers.rbegin(); it != modifiers.rend(); ++it)
            events.push_back(key_event(*it, KEYEVENTF_KEYUP));
        return inject(events, "press_key");
    }

    OperationResult type_text(std::string_view value)
    {
        if (value.empty() || value.size() > 32768)
            return OperationResult::failure(error("type_text", "validation_error", "Text must contain 1..32768 UTF-8 bytes"));
        const auto text = wide(value, "type_text");
        std::vector<INPUT> events;
        events.reserve(text.size() * 2);
        for (wchar_t code_unit : text)
        {
            INPUT input{};
            input.type = INPUT_KEYBOARD;
            input.ki.wScan = static_cast<WORD>(code_unit);
            input.ki.dwFlags = KEYEVENTF_UNICODE;
            events.push_back(input);
            input.ki.dwFlags |= KEYEVENTF_KEYUP;
            events.push_back(input);
        }
        return inject(events, "type_text");
    }
}
