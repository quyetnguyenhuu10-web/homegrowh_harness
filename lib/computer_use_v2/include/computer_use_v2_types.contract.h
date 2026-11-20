#pragma once

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <variant>
#include <vector>

#include <nlohmann/json.hpp>
#include <computer_use_v2_result.contract.h>

namespace computer_use_v2
{
    using WindowHandle = std::uint64_t;

    class CursorShapeScope;
    Result<CursorShapeScope> set_cursor_shape(std::wstring_view filename);
    Result<CursorShapeScope> set_cursor_theme();

    // Actual Windows cursor shape. The OS theme is restored automatically when
    // the scope ends (including early returns and exceptions).
    class CursorShapeScope final
    {
    public:
        CursorShapeScope(const CursorShapeScope&) = delete;
        CursorShapeScope& operator=(const CursorShapeScope&) = delete;
        CursorShapeScope(CursorShapeScope&& other) noexcept;
        CursorShapeScope& operator=(CursorShapeScope&& other) noexcept;
        ~CursorShapeScope() noexcept;

        // Re-apply the active theme after Windows broadcasts a cursor-scheme
        // reload. Does not end this RAII lease or change its owner.
        OperationResult refresh_theme();

    private:
        friend Result<CursorShapeScope> set_cursor_shape(std::wstring_view filename);
        friend Result<CursorShapeScope> set_cursor_theme();
        explicit CursorShapeScope(std::uintptr_t lease) noexcept : lease_(lease) {}
        std::uintptr_t lease_ = 0;
    };

    struct Window
    {
        WindowHandle handle = 0;
        std::uint32_t process_id = 0;
        std::string title;
        std::string class_name;
        bool visible = false;
        bool foreground = false;
    };

    struct Point
    {
        std::int32_t x = 0;
        std::int32_t y = 0;
    };

    struct WindowInfo
    {
        Window window;
        // Virtual-desktop physical pixels. width/height match window-relative points.
        std::int32_t x = 0;
        std::int32_t y = 0;
        std::int32_t width = 0;
        std::int32_t height = 0;
        bool minimized = false;
        bool maximized = false;
    };

    struct WindowScreenshot
    {
        struct Cursor
        {
            Point screen;
            // Image/window-frame pixels, NOT client-area pixels. May be outside
            // the image bounds when inside is false.
            std::int64_t image_x = 0;
            std::int64_t image_y = 0;
            double relative_x = 0.0;
            double relative_y = 0.0;
            bool visible = false;
            bool inside = false;
        };
        std::string mime = "image/png";
        std::uint32_t width = 0;
        std::uint32_t height = 0;
        std::vector<std::uint8_t> bytes;
        Cursor cursor;
    };

    struct ElementRef
    {
        // Child ordinals in the UIA Control View, relative to the selected window.
        // The runtime_id is checked again before the click so a changed tree cannot
        // silently redirect an old reference to a different control.
        WindowHandle window = 0;
        std::uint32_t process_id = 0;
        std::vector<std::uint32_t> path;
        std::vector<std::int32_t> runtime_id;
        std::string automation_id;
        std::string name;
        std::string class_name;
        std::int32_t control_type = 0;
    };

    struct Element
    {
        std::uint32_t index = 0; // Index only within this scan result.
        std::uint32_t depth = 0;
        ElementRef reference;
        std::string localized_control_type;
        bool enabled = false;
        bool offscreen = false;
    };

    struct Inspection
    {
        std::vector<Element> elements;
        bool truncated = false;
    };

    // Canonical single Computer Use operation. A target positions the physical
    // cursor; the action alone decides whether to inject any input. The
    // executable requires action=null explicitly for move-only (nullopt here).
    struct Target
    {
        std::variant<Point, ElementRef> value;
    };

    struct Action
    {
        enum class Kind
        {
            none, left, right, double_click, scroll, text, press_key, drag,
            scan_windows, get_window, screenshot, list_elements,
        };
        Kind kind = Kind::none;
        std::string text;
        std::int32_t delta = 0;
        std::uint16_t virtual_key = 0;
        std::optional<Target> destination;
        bool visible_only = true;
        std::uint32_t max_depth = 8;
        std::uint32_t max_elements = 500;
    };
}
