#include <computer_use_v2>
#include "session_state.h"
#include "computer_use.window.support_public.h"
#include "computer_use.screenshot.support_public.h"
#include "computer_use.uia.support_public.h"

#include "windows/double_click.h"
#include "windows/left_button.h"
#include "windows/left_click.h"
#include "windows/move_cursor.h"
#include "windows/pin_window.h"
#include "windows/press_key.h"
#include "windows/resolve_element_point.h"
#include "windows/right_click.h"
#include "windows/scroll_wheel.h"
#include "windows/type_text.h"
#include "windows/window_info.h"

#include <cstdint>
#include <limits>
#include <string_view>
#include <utility>

namespace computer_use_v2
{
namespace
{
using Answer = Result<nlohmann::json>;

Answer invalid(std::string_view message)
{
    return Answer::failure(
        {"computer_use_v2", "computer_use", "validation_error", std::string(message), {}, {}});
}

Answer native_error(const detail::windows::NativeError& native)
{
    return Answer::failure({"computer_use_v2",
                            "computer_use",
                            native.type,
                            native.message,
                            {{{"api", native.api},
                              {"category", native.category},
                              {"code", native.code},
                              {"native_operation", native.operation}}},
                            {}});
}

Answer done() { return Answer::success(true); }

detail::windows::ElementTarget native_target(const ElementRef& element)
{
    return {element.window,        element.process_id, element.path,       element.runtime_id,
            element.automation_id, element.name,       element.class_name, element.control_type};
}

Result<std::pair<std::int32_t, std::int32_t>> position(WindowHandle window, const Target& target,
                                                       const detail::windows::NativeWindowInfo& info)
{
    if (const auto* point = std::get_if<Point>(&target.value))
    {
        if (point->x < 0 || point->y < 0 || point->x >= info.width || point->y >= info.height)
            return Result<std::pair<std::int32_t, std::int32_t>>::failure(
                {"computer_use_v2",
                 "computer_use",
                 "validation_error",
                 "Target point is outside the window bounds",
                 {{{"x", point->x}, {"y", point->y}, {"width", info.width}, {"height", info.height}}},
                 {}});
        const auto x = static_cast<std::int64_t>(info.x) + point->x;
        const auto y = static_cast<std::int64_t>(info.y) + point->y;
        if (x < (std::numeric_limits<std::int32_t>::min)() ||
            x > (std::numeric_limits<std::int32_t>::max)() ||
            y < (std::numeric_limits<std::int32_t>::min)() || y > (std::numeric_limits<std::int32_t>::max)())
            return Result<std::pair<std::int32_t, std::int32_t>>::failure(
                {"computer_use_v2",
                 "computer_use",
                 "validation_error",
                 "Physical target coordinates overflow",
                 {},
                 {}});
        return Result<std::pair<std::int32_t, std::int32_t>>::success(
            {static_cast<std::int32_t>(x), static_cast<std::int32_t>(y)});
    }
    auto resolved =
        detail::windows::resolve_element_point(window, native_target(std::get<ElementRef>(target.value)));
    if (!resolved)
        return Result<std::pair<std::int32_t, std::int32_t>>::failure(
            {"computer_use_v2",
             "computer_use",
             resolved.error->type,
             resolved.error->message,
             {{{"api", resolved.error->api},
               {"category", resolved.error->category},
               {"code", resolved.error->code},
               {"native_operation", resolved.error->operation}}},
             {}});
    return Result<std::pair<std::int32_t, std::int32_t>>::success(*resolved.value);
}

nlohmann::json window_json(const Window& w)
{
    return {{"window", std::to_string(w.handle)}, {"process_id", w.process_id}, {"title", w.title},
            {"class_name", w.class_name},         {"visible", w.visible},       {"foreground", w.foreground}};
}

nlohmann::json element_json(const ElementRef& ref)
{
    return {{"window", std::to_string(ref.window)}, {"process_id", ref.process_id},       {"path", ref.path},
            {"runtime_id", ref.runtime_id},         {"automation_id", ref.automation_id}, {"name", ref.name},
            {"class_name", ref.class_name},         {"control_type", ref.control_type}};
}
} // namespace

Result<nlohmann::json> computer_use(WindowHandle window, std::optional<Target> target,
                                    std::optional<Action> action)
{
    auto permitted = detail::require_active_session("computer_use");
    if (!permitted)
        return Answer::failure(std::move(*permitted.error));
    const auto kind = action ? action->kind : Action::Kind::none;
    if (kind == Action::Kind::scan_windows)
    {
        if (window || target)
            return invalid("scan_windows requires window=0 and target=null");
        auto listed = query_detail::scan_windows(action->visible_only);
        if (!listed)
            return Answer::failure(std::move(*listed.error));
        nlohmann::json value = nlohmann::json::array();
        for (const auto& w : *listed.value)
            value.push_back(window_json(w));
        return Answer::success(std::move(value));
    }
    if (!window)
        return invalid("A nonzero window is required for this action");
    if (kind == Action::Kind::get_window || kind == Action::Kind::screenshot ||
        kind == Action::Kind::list_elements)
    {
        if (target)
            return invalid("Read actions require target=null");
        if (kind == Action::Kind::get_window)
        {
            auto info = query_detail::get_window(window);
            if (!info)
                return Answer::failure(std::move(*info.error));
            auto value = window_json(info.value->window);
            value.update({{"x", info.value->x},
                          {"y", info.value->y},
                          {"width", info.value->width},
                          {"height", info.value->height},
                          {"minimized", info.value->minimized},
                          {"maximized", info.value->maximized}});
            return Answer::success(std::move(value));
        }
        if (kind == Action::Kind::screenshot)
        {
            auto capture = query_detail::screenshot_window(window);
            if (!capture)
                return Answer::failure(std::move(*capture.error));
            // Bytes are returned as a JSON binary value; only the executable
            // boundary converts them into model-visible PNG content parts.
            return Answer::success(
                {{"mime", capture.value->mime},
                 {"width", capture.value->width},
                 {"height", capture.value->height},
                 {"cursor",
                  {{"screen", {{"x", capture.value->cursor.screen.x}, {"y", capture.value->cursor.screen.y}}},
                   {"image", {{"x", capture.value->cursor.image_x}, {"y", capture.value->cursor.image_y}}},
                   {"relative",
                    {{"x", capture.value->cursor.relative_x}, {"y", capture.value->cursor.relative_y}}},
                   {"visible", capture.value->cursor.visible},
                   {"inside", capture.value->cursor.inside}}},
                 {"bytes", nlohmann::json::binary(std::move(capture.value->bytes))}});
        }
        if (!action->max_depth || !action->max_elements)
            return invalid("max_depth and max_elements must be positive");
        auto inspection = query_detail::list_elements(window, action->max_depth, action->max_elements);
        if (!inspection)
            return Answer::failure(std::move(*inspection.error));
        nlohmann::json elements = nlohmann::json::array();
        for (const auto& e : inspection.value->elements)
            elements.push_back({{"index", e.index},
                                {"depth", e.depth},
                                {"reference", element_json(e.reference)},
                                {"localized_control_type", e.localized_control_type},
                                {"enabled", e.enabled},
                                {"offscreen", e.offscreen}});
        return Answer::success(
            {{"elements", std::move(elements)}, {"truncated", inspection.value->truncated}});
    }

    if (!target)
        return invalid("Target is required for every interaction; it positions the cursor without clicking");
    if (kind == Action::Kind::scroll && (!action || action->delta == 0))
        return invalid("scroll requires nonzero delta");
    if (kind == Action::Kind::press_key && (!action || !action->virtual_key))
        return invalid("press_key requires nonzero virtual_key");
    if (kind == Action::Kind::drag && (!action || !action->destination || !target))
        return invalid("drag requires target and action.to");

    auto pinned = detail::windows::pin_window(window);
    if (!pinned)
        return native_error(*pinned.error);

    // The resident's VisualSession owns one native cursor-theme lease from
    // registration through cancellation. Do not install a short-lived
    // single-shape lease here: its destructor calls SPI_SETCURSORS, which
    // replaces the resident's theme with the user's scheme after *every*
    // move/click/drag and makes pointer artwork switch mid-session.

    if (target)
    {
        auto info = detail::windows::read_window_info(window);
        if (!info)
            return native_error(*info.error);
        auto point = position(window, *target, *info.value);
        if (!point)
            return Answer::failure(std::move(*point.error));
        // Validate drag's destination BEFORE pressing the left button.
        std::optional<std::pair<std::int32_t, std::int32_t>> destination;
        if (kind == Action::Kind::drag)
        {
            auto to = position(window, *action->destination, *info.value);
            if (!to)
                return Answer::failure(std::move(*to.error));
            destination = *to.value;
        }
        auto moved = detail::windows::move_cursor_smooth(point.value->first, point.value->second);
        if (!moved)
            return native_error(*moved.error);
        if (destination)
        {
            auto down = detail::windows::set_left_button(true);
            if (!down)
                return native_error(*down.error);
            auto dragged = detail::windows::move_cursor_smooth(destination->first, destination->second);
            auto released = detail::windows::set_left_button(false);
            if (!dragged || !released)
            {
                std::vector<Error> causes;
                if (!dragged)
                    causes.push_back(*native_error(*dragged.error).error);
                if (!released)
                    causes.push_back(*native_error(*released.error).error);
                return Answer::failure({"computer_use_v2",
                                        "computer_use",
                                        "dependency_error",
                                        "Drag or button release failed",
                                        {},
                                        std::move(causes)});
            }
            return done();
        }
    }

    // Target selection never clicks. Even an element is resolved only to a
    // physical point; InvokePattern is deliberately not used.
    // Foreground can change during the animated cursor move. Re-pin immediately
    // before injecting input rather than letting SendInput hit another app.
    if (kind != Action::Kind::none)
    {
        auto verified = detail::windows::pin_window(window);
        if (!verified)
            return native_error(*verified.error);
    }
    switch (kind)
    {
    case Action::Kind::none:
        return done();
    case Action::Kind::left:
    case Action::Kind::right:
    case Action::Kind::double_click:
    {
        auto result = kind == Action::Kind::left    ? detail::windows::left_click()
                      : kind == Action::Kind::right ? detail::windows::right_click()
                                                    : detail::windows::double_click();
        return result ? done() : native_error(*result.error);
    }
    case Action::Kind::scroll:
    {
        auto result = detail::windows::scroll_wheel(action->delta);
        return result ? done() : native_error(*result.error);
    }
    case Action::Kind::text:
    {
        // Text is an explicit action; it owns the focus click, not target.
        auto clicked = detail::windows::left_click();
        if (!clicked)
            return native_error(*clicked.error);
        auto verified = detail::windows::pin_window(window);
        if (!verified)
            return native_error(*verified.error);
        auto typed = detail::windows::type_text_input(action->text);
        return typed ? done() : native_error(*typed.error);
    }
    case Action::Kind::press_key:
    {
        auto pressed = detail::windows::press_virtual_key(action->virtual_key);
        return pressed ? done() : native_error(*pressed.error);
    }
    default:
        return invalid("Unsupported action");
    }
}
} // namespace computer_use_v2

namespace computer_use_v2
{
// The stable Public entries share private, directly owned query groups with
// computer_use; no Public operation calls another Public operation.
Result<std::vector<Window>> scan_windows(bool visible_only)
{
    return query_detail::scan_windows(visible_only);
}
Result<WindowInfo> get_window(WindowHandle window) { return query_detail::get_window(window); }
Result<WindowScreenshot> screenshot_window(WindowHandle window)
{
    return query_detail::screenshot_window(window);
}
Result<Inspection> list_elements(WindowHandle window, std::uint32_t max_depth, std::uint32_t max_elements)
{
    return query_detail::list_elements(window, max_depth, max_elements);
}
} // namespace computer_use_v2
