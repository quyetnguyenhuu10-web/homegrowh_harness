#pragma once

#include <computer_use>

namespace computer_use::detail::windows
{
    Result<std::vector<Window>> list_windows(bool visible_only);
    Result<Window> get_window(WindowHandle window);
    Result<std::vector<Window>> list_app_windows(std::uint32_t pid, bool visible_only);
    Result<std::uint32_t> launch_app(const LaunchRequest& request);
    OperationResult activate_window(WindowHandle handle);
    Result<Rectangle> window_bounds(WindowHandle handle);
    Result<Capture> capture_window(WindowHandle handle);
    Result<Point> cursor_position();
    OperationResult move_mouse(Point point);
    OperationResult mouse_click(Point point, MouseButton button, std::uint32_t count);
    OperationResult mouse_drag(Point start, Point end);
    OperationResult mouse_scroll(Point point, std::int32_t wheel_delta_x, std::int32_t wheel_delta_y);
    OperationResult press_key(std::string_view chord);
    OperationResult type_text(std::string_view utf8);
    Result<Inspection> inspect(WindowHandle window, std::uint32_t max_depth,
        std::uint32_t max_elements);
    Result<std::vector<Element>> find(WindowHandle window, const Selector& selector);
    Result<std::string> read_value(WindowHandle window, const Selector& selector);
    Result<std::string> read_text(WindowHandle window, const Selector& selector, std::uint32_t max_characters);
    OperationResult select_text(WindowHandle window, const Selector& selector,
        std::string_view text, bool case_sensitive);
    OperationResult act(WindowHandle window, const Selector& selector, const Action& action);
    OperationResult scroll(WindowHandle window, const Selector& selector,
        ScrollStep horizontal, ScrollStep vertical);
    Result<Point> clickable_point(WindowHandle window, const Selector& selector);
    Result<Rectangle> desktop_bounds();
    Result<Capture> capture_region(Rectangle rectangle);
    Result<std::vector<std::uint8_t>> encode_png(const Capture& screenshot);
    OperationResult click_at(Point point);
}
