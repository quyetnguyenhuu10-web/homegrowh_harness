#include <computer_use>

#include "error.h"
#include "windows/backend.h"

#include <unordered_map>

namespace computer_use
{
    void to_json(nlohmann::json& json, const Error& error)
    {
        json = {{"source", error.source}, {"operation", error.operation},
            {"type", error.type}, {"message", error.message},
            {"data", error.data}, {"causes", error.causes}};
    }

    Result<std::vector<Window>> list_windows(bool visible_only)
    {
        try { return detail::windows::list_windows(visible_only); }
        catch (...) { return Result<std::vector<Window>>::failure(detail::exception_error("list_windows")); }
    }

    Result<Window> get_window(WindowHandle window)
    {
        try { return detail::windows::get_window(window); }
        catch (...) { return Result<Window>::failure(detail::exception_error("get_window")); }
    }

    Result<std::vector<Window>> list_app_windows(std::uint32_t pid, bool visible_only)
    {
        try { return detail::windows::list_app_windows(pid, visible_only); }
        catch (...) { return Result<std::vector<Window>>::failure(detail::exception_error("list_app_windows")); }
    }

    Result<std::vector<Application>> list_apps(bool visible_only)
    {
        try
        {
            const auto windows = detail::windows::list_windows(visible_only);
            if (!windows) return Result<std::vector<Application>>::failure(std::move(*windows.error));
            std::vector<Application> result;
            std::unordered_map<std::uint32_t, std::size_t> positions;
            for (const auto& item : *windows.value)
            {
                const auto it = positions.find(item.process_id);
                if (it == positions.end())
                {
                    positions.emplace(item.process_id, result.size());
                    result.push_back({item.process_id, {item}});
                }
                else result[it->second].windows.push_back(item);
            }
            return Result<std::vector<Application>>::success(std::move(result));
        }
        catch (...) { return Result<std::vector<Application>>::failure(detail::exception_error("list_apps")); }
    }

    Result<std::uint32_t> launch_app(const LaunchRequest& request)
    {
        try { return detail::windows::launch_app(request); }
        catch (...) { return Result<std::uint32_t>::failure(detail::exception_error("launch_app")); }
    }

    OperationResult activate_window(WindowHandle window)
    {
        try { return detail::windows::activate_window(window); }
        catch (...) { return OperationResult::failure(detail::exception_error("activate_window")); }
    }

    Result<Rectangle> window_bounds(WindowHandle window)
    {
        try { return detail::windows::window_bounds(window); }
        catch (...) { return Result<Rectangle>::failure(detail::exception_error("window_bounds")); }
    }

    Result<Capture> capture_window(WindowHandle window)
    {
        try { return detail::windows::capture_window(window); }
        catch (...) { return Result<Capture>::failure(detail::exception_error("capture_window")); }
    }

    Result<WindowState> get_window_state(WindowHandle window, StateOptions options)
    {
        try
        {
            auto details = detail::windows::get_window(window);
            if (!details) return Result<WindowState>::failure(std::move(*details.error));
            auto bounds = detail::windows::window_bounds(window);
            if (!bounds) return Result<WindowState>::failure(std::move(*bounds.error));
            WindowState state;
            state.window = std::move(*details.value);
            state.bounds = *bounds.value;
            if (options.include_text)
            {
                auto observation = detail::windows::inspect(window, options.max_depth, options.max_elements);
                if (!observation) return Result<WindowState>::failure(std::move(*observation.error));
                state.accessibility = std::move(*observation.value);
            }
            if (options.include_screenshot)
            {
                auto screenshot = detail::windows::capture_window(window);
                if (!screenshot) return Result<WindowState>::failure(std::move(*screenshot.error));
                state.screenshot = std::move(*screenshot.value);
            }
            return Result<WindowState>::success(std::move(state));
        }
        catch (...) { return Result<WindowState>::failure(detail::exception_error("get_window_state")); }
    }

    Result<Inspection> inspect(WindowHandle window, std::uint32_t max_depth, std::uint32_t max_elements)
    {
        try { return detail::windows::inspect(window, max_depth, max_elements); }
        catch (...) { return Result<Inspection>::failure(detail::exception_error("inspect")); }
    }

    Result<std::vector<Element>> find(WindowHandle window, const Selector& selector)
    {
        try { return detail::windows::find(window, selector); }
        catch (...) { return Result<std::vector<Element>>::failure(detail::exception_error("find")); }
    }

    Result<std::string> read_value(WindowHandle window, const Selector& selector)
    {
        try { return detail::windows::read_value(window, selector); }
        catch (...) { return Result<std::string>::failure(detail::exception_error("read_value")); }
    }

    Result<std::string> read_text(WindowHandle window, const Selector& selector, std::uint32_t max_characters)
    {
        try { return detail::windows::read_text(window, selector, max_characters); }
        catch (...) { return Result<std::string>::failure(detail::exception_error("read_text")); }
    }

    OperationResult select_text(WindowHandle window, const Selector& selector,
        std::string_view text, bool case_sensitive)
    {
        try { return detail::windows::select_text(window, selector, text, case_sensitive); }
        catch (...) { return OperationResult::failure(detail::exception_error("select_text")); }
    }

    OperationResult act(WindowHandle window, const Selector& selector, const Action& action)
    {
        try { return detail::windows::act(window, selector, action); }
        catch (...) { return OperationResult::failure(detail::exception_error("act")); }
    }

    OperationResult perform_secondary_action(WindowHandle window, const Selector& selector,
        SecondaryAction secondary)
    {
        try
        {
            OperationResult result;
            switch (secondary)
            {
            case SecondaryAction::raise:
                result = detail::windows::act(window, selector, {ActionKind::focus, {}}); break;
            case SecondaryAction::expand:
                result = detail::windows::act(window, selector, {ActionKind::expand, {}}); break;
            case SecondaryAction::collapse:
                result = detail::windows::act(window, selector, {ActionKind::collapse, {}}); break;
            case SecondaryAction::scroll_up:
                result = detail::windows::scroll(window, selector,
                    ScrollStep::none, ScrollStep::small_decrement); break;
            case SecondaryAction::scroll_down:
                result = detail::windows::scroll(window, selector,
                    ScrollStep::none, ScrollStep::small_increment); break;
            case SecondaryAction::scroll_left:
                result = detail::windows::scroll(window, selector,
                    ScrollStep::small_decrement, ScrollStep::none); break;
            case SecondaryAction::scroll_right:
                result = detail::windows::scroll(window, selector,
                    ScrollStep::small_increment, ScrollStep::none); break;
            default:
                return OperationResult::failure(detail::error("perform_secondary_action",
                    "validation_error", "Unknown secondary action"));
            }
            if (!result)
                return OperationResult::failure(Error{"computer_use", "perform_secondary_action",
                    "dependency_error", "Secondary UIA action failed", {}, {std::move(*result.error)}});
            return result;
        }
        catch (const detail::ErrorException& ex)
        {
            return OperationResult::failure(Error{"computer_use", "perform_secondary_action",
                "dependency_error", "Secondary UIA action failed", {}, {ex.original()}});
        }
        catch (...) { return OperationResult::failure(detail::exception_error("perform_secondary_action")); }
    }

    OperationResult scroll(WindowHandle window, const Selector& selector,
        ScrollStep horizontal, ScrollStep vertical)
    {
        try { return detail::windows::scroll(window, selector, horizontal, vertical); }
        catch (...) { return OperationResult::failure(detail::exception_error("scroll")); }
    }

    Result<Point> clickable_point(WindowHandle window, const Selector& selector)
    {
        try { return detail::windows::clickable_point(window, selector); }
        catch (...) { return Result<Point>::failure(detail::exception_error("clickable_point")); }
    }

    Result<Rectangle> desktop_bounds()
    {
        try { return detail::windows::desktop_bounds(); }
        catch (...) { return Result<Rectangle>::failure(detail::exception_error("desktop_bounds")); }
    }

    Result<Capture> capture_region(Rectangle rectangle)
    {
        try { return detail::windows::capture_region(rectangle); }
        catch (...) { return Result<Capture>::failure(detail::exception_error("capture_region")); }
    }

    Result<std::vector<std::uint8_t>> encode_png(const Capture& screenshot)
    {
        try { return detail::windows::encode_png(screenshot); }
        catch (...) { return Result<std::vector<std::uint8_t>>::failure(detail::exception_error("encode_png")); }
    }

    Result<Point> cursor_position()
    {
        try { return detail::windows::cursor_position(); }
        catch (...) { return Result<Point>::failure(detail::exception_error("cursor_position")); }
    }

    OperationResult move_mouse(Point point)
    {
        try { return detail::windows::move_mouse(point); }
        catch (...) { return OperationResult::failure(detail::exception_error("move_mouse")); }
    }

    OperationResult mouse_click(Point point, MouseButton button, std::uint32_t click_count)
    {
        try { return detail::windows::mouse_click(point, button, click_count); }
        catch (...) { return OperationResult::failure(detail::exception_error("mouse_click")); }
    }

    OperationResult mouse_drag(Point start, Point end)
    {
        try { return detail::windows::mouse_drag(start, end); }
        catch (...) { return OperationResult::failure(detail::exception_error("mouse_drag")); }
    }

    OperationResult mouse_scroll(Point point, std::int32_t wheel_delta_x, std::int32_t wheel_delta_y)
    {
        try { return detail::windows::mouse_scroll(point, wheel_delta_x, wheel_delta_y); }
        catch (...) { return OperationResult::failure(detail::exception_error("mouse_scroll")); }
    }

    OperationResult press_key(std::string_view chord)
    {
        try { return detail::windows::press_key(chord); }
        catch (...) { return OperationResult::failure(detail::exception_error("press_key")); }
    }

    OperationResult type_text(std::string_view utf8)
    {
        try { return detail::windows::type_text(utf8); }
        catch (...) { return OperationResult::failure(detail::exception_error("type_text")); }
    }

    OperationResult click_at(Point point)
    {
        try { return detail::windows::click_at(point); }
        catch (...) { return OperationResult::failure(detail::exception_error("click_at")); }
    }
}
