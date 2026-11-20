#include <computer_use_cli>
#include "visual_session.h"
#include "capture_codec.h"

#include <computer_use_v2>
#include <computer_use_v2_resident.contract.h>
#include <message_hub/message_hub.h>

#include <nlohmann/json.hpp>

#include <algorithm>
#include <chrono>
#include <charconv>
#include <cstdint>
#include <iostream>
#include <fstream>
#include <iterator>
#include <limits>
#include <stdexcept>
#include <thread>
#include <string>
#include <string_view>
#include <type_traits>
#include <utility>
#include <vector>

namespace
{
using json = nlohmann::json;
using namespace computer_use_v2;
using computer_use_cli::codec::base64_png;
using computer_use_cli::codec::reference_json;
using computer_use_cli::codec::window_json;
// The graphical overlay is owned ONLY by the resident-channel service.
// Legacy test/CLI calls never spawn UI or change desktop appearance.
VisualSession* resident_visual = nullptr;

struct BadRequest final : std::runtime_error
{
    explicit BadRequest(std::string reason) : std::runtime_error(std::move(reason)) {}
};

[[noreturn]] void invalid(std::string reason) { throw BadRequest(std::move(reason)); }

const json& object(const json& value, std::string_view name)
{
    if (!value.is_object())
        invalid(std::string(name) + " must be an object");
    return value;
}

const json& field(const json& value, const char* name)
{
    if (!value.contains(name))
        invalid(std::string("Missing field: ") + name);
    return value.at(name);
}

std::string string_field(const json& value, const char* name)
{
    const auto& raw = field(value, name);
    if (!raw.is_string())
        invalid(std::string(name) + " must be a string");
    return raw.get<std::string>();
}

template <typename T> T integer(const json& raw, std::string_view name)
{
    static_assert(std::is_integral_v<T>);
    if (raw.is_number_unsigned())
    {
        const auto v = raw.get<std::uint64_t>();
        if (v > static_cast<std::uint64_t>((std::numeric_limits<T>::max)()))
            invalid(std::string(name) + " is outside its integer range");
        return static_cast<T>(v);
    }
    if (raw.is_number_integer())
    {
        const auto v = raw.get<std::int64_t>();
        if constexpr (std::is_signed_v<T>)
        {
            if (v < static_cast<std::int64_t>((std::numeric_limits<T>::min)()) ||
                v > static_cast<std::int64_t>((std::numeric_limits<T>::max)()))
                invalid(std::string(name) + " is outside its integer range");
        }
        else if (v < 0 ||
                 static_cast<std::uint64_t>(v) > static_cast<std::uint64_t>((std::numeric_limits<T>::max)()))
            invalid(std::string(name) + " is outside its integer range");
        return static_cast<T>(v);
    }
    invalid(std::string(name) + " must be an integer");
}

WindowHandle window_handle(const json& raw)
{
    if (raw.is_string())
    {
        const auto& value = raw.get_ref<const std::string&>();
        WindowHandle result = 0;
        if (value.empty())
            invalid("window must be a nonempty decimal HWND string");
        const auto [end, error] = std::from_chars(value.data(), value.data() + value.size(), result);
        if (error != std::errc{} || end != value.data() + value.size() || result == 0)
            invalid("window must be a nonzero decimal HWND string");
        return result;
    }
    const auto result = integer<WindowHandle>(raw, "window");
    if (result == 0)
        invalid("window must be nonzero");
    return result;
}

WindowHandle window_argument(const json& input) { return window_handle(field(input, "window")); }

std::uint32_t positive_limit(const json& input, const char* name, std::uint32_t fallback,
                             std::uint32_t maximum)
{
    if (!input.contains(name))
        return fallback;
    const auto value = integer<std::uint32_t>(input.at(name), name);
    if (!value || value > maximum)
        invalid(std::string(name) + " must be between 1 and " + std::to_string(maximum));
    return value;
}

Point point_argument(const json& input)
{
    const auto& point = input.contains("point") ? object(input.at("point"), "point") : input;
    return {integer<std::int32_t>(field(point, "x"), "x"), integer<std::int32_t>(field(point, "y"), "y")};
}

ElementRef element_argument(const json& raw)
{
    const auto& value = object(raw, "element");
    ElementRef ref;
    ref.window = window_handle(field(value, "window"));
    ref.process_id = integer<std::uint32_t>(field(value, "process_id"), "process_id");
    const auto& path = field(value, "path");
    const auto& runtime_id = field(value, "runtime_id");
    if (!path.is_array() || !runtime_id.is_array())
        invalid("path and runtime_id must be arrays");
    if (path.size() > 256 || runtime_id.size() > 256)
        invalid("path and runtime_id may contain no more than 256 items");
    for (const auto& index : path)
        ref.path.push_back(integer<std::uint32_t>(index, "path index"));
    for (const auto& id : runtime_id)
        ref.runtime_id.push_back(integer<std::int32_t>(id, "runtime_id item"));
    ref.automation_id = string_field(value, "automation_id");
    ref.name = string_field(value, "name");
    ref.class_name = string_field(value, "class_name");
    ref.control_type = integer<std::int32_t>(field(value, "control_type"), "control_type");
    return ref;
}

Target target_argument(const json& raw)
{
    const auto& value = object(raw, "target");
    const bool has_element = value.contains("element");
    const bool has_point = value.contains("point");
    if (has_element == has_point || value.size() != 1)
        invalid("target must contain exactly one of element or point");
    return has_element ? Target{element_argument(value.at("element"))}
                       : Target{point_argument(object(value.at("point"), "point"))};
}

Action action_argument(const json& raw)
{
    const auto& value = object(raw, "action");
    const std::string type = string_field(value, "type");
    Action action;
    if (type == "left")
        action.kind = Action::Kind::left;
    else if (type == "right")
        action.kind = Action::Kind::right;
    else if (type == "double_click")
        action.kind = Action::Kind::double_click;
    else if (type == "scroll")
    {
        action.kind = Action::Kind::scroll;
        action.delta = integer<std::int32_t>(field(value, "delta"), "delta");
        if (!action.delta)
            invalid("scroll delta must not be zero");
    }
    else if (type == "text")
    {
        action.kind = Action::Kind::text;
        action.text = string_field(value, "text");
    }
    else if (type == "press_key")
    {
        action.kind = Action::Kind::press_key;
        action.virtual_key = integer<std::uint16_t>(field(value, "virtual_key"), "virtual_key");
        if (!action.virtual_key)
            invalid("virtual_key must not be zero");
    }
    else if (type == "drag")
    {
        action.kind = Action::Kind::drag;
        action.destination = target_argument(field(value, "to"));
    }
    else
        invalid("action.type must be left, right, double_click, scroll, text, press_key, or drag; use "
                "action=null to move only");

    const std::size_t expected =
        (type == "scroll" || type == "text" || type == "press_key" || type == "drag") ? 2 : 1;
    if (value.size() != expected)
        invalid("action contains fields unrelated to its type");
    return action;
}

json outcome(const json& value) { return {{"value", value}, {"error", nullptr}}; }
json outcome_error(const Error& error) { return {{"value", nullptr}, {"error", error}}; }

template <typename T, typename Serialize> json read_result(Result<T> result, Serialize serialize)
{
    if (!result)
        return outcome_error(*result.error);
    return outcome(serialize(*result.value));
}

json execute(std::string_view operation, const json& raw_input)
{
    const auto& input = object(raw_input, "input");
    if (operation == "register_session" || operation == "cancel_session")
    {
        if (!input.empty())
            invalid("Session registration and cancellation take no arguments");
        const auto result = operation == "register_session" ? register_session() : cancel_session();
        return read_result(std::move(result), [](const json& value) { return value; });
    }
    // Each model-visible interaction selects its action through its tool
    // name, never through an unvalidated action object.
    const auto separator = operation.rfind('_');
    if (separator != std::string_view::npos &&
        (operation.substr(separator) == "_point" || operation.substr(separator) == "_element") &&
        operation != "computer_use_point" && operation != "computer_use_element")
    {
        const bool by_point = operation.substr(separator) == "_point";
        const auto verb = operation.substr(0, separator);
        const char* key = by_point ? "point" : "element";
        const bool has_value =
            verb == "scroll" || verb == "type_text" || verb == "press_key" || verb == "drag";
        const std::size_t expected = has_value ? 3 : 2;
        if (!input.contains("window") || !input.contains(key) || input.size() != expected)
            invalid("Interaction requires window, target and only its action-specific argument");
        const auto window = window_argument(input);
        const Target target = by_point ? Target{point_argument(object(input.at(key), "point"))}
                                       : Target{element_argument(input.at(key))};
        std::optional<Action> action;
        if (verb == "move")
        {
        }
        else
        {
            json command;
            if (verb == "left_click")
                command = {{"type", "left"}};
            else if (verb == "right_click")
                command = {{"type", "right"}};
            else if (verb == "double_click")
                command = {{"type", "double_click"}};
            else if (verb == "scroll")
                command = {{"type", "scroll"}, {"delta", field(input, "delta")}};
            else if (verb == "type_text")
                command = {{"type", "text"}, {"text", field(input, "text")}};
            else if (verb == "press_key")
                command = {{"type", "press_key"}, {"virtual_key", field(input, "virtual_key")}};
            else if (verb == "drag")
                command = {{"type", "drag"}, {"to", json{{key, field(input, "to")}}}};
            else
                invalid("Unknown interaction action");
            action = action_argument(command);
        }
        return read_result(computer_use(window, target, action), [](const json& value) { return value; });
    }
    if (operation == "computer_use_point" || operation == "computer_use_element")
    {
        const bool by_point = operation == "computer_use_point";
        const char* key = by_point ? "point" : "element";
        if (input.size() != 3 || !input.contains("window") || !input.contains(key) ||
            !input.contains("action"))
            invalid("Computer Use requires exactly window, the selected target, and action");
        const auto window = window_argument(input);
        const Target target = by_point ? Target{point_argument(object(input.at(key), "point"))}
                                       : Target{element_argument(input.at(key))};
        const auto& raw_action = input.at("action");
        std::optional<Action> action;
        if (!raw_action.is_null())
        {
            json normalized = raw_action;
            if (normalized.is_object() && normalized.value("type", "") == "drag" && normalized.contains("to"))
            {
                normalized["to"] = {{key, normalized["to"]}};
            }
            action = action_argument(normalized);
        }
        return read_result(computer_use(window, target, action), [](const json& value) { return value; });
    }
    if (operation == "computer_use")
    {
        const WindowHandle window = window_argument(input);
        const Target target = target_argument(field(input, "target"));
        const auto& raw_action = field(input, "action");
        const std::optional<Action> action =
            raw_action.is_null() ? std::nullopt : std::optional<Action>{action_argument(raw_action)};
        if (input.size() != 3U)
            invalid("computer_use requires exactly window, target, and action (null when moving only)");
        return read_result(computer_use(window, target, action), [](const json& value) { return value; });
    }
    if (operation == "scan_windows")
    {
        bool visible_only = true;
        if (input.contains("visible_only"))
        {
            if (!input.at("visible_only").is_boolean())
                invalid("visible_only must be boolean");
            visible_only = input.at("visible_only").get<bool>();
        }
        return read_result(scan_windows(visible_only),
                           [](const auto& windows)
                           {
                               json values = json::array();
                               for (const auto& window : windows)
                                   values.push_back(window_json(window));
                               return values;
                           });
    }
    if (operation == "get_window")
    {
        const auto handle = window_argument(input);
        const bool with_elements = input.contains("include_elements") ? [&]
        {
            if (!input.at("include_elements").is_boolean())
                invalid("include_elements must be boolean");
            return input.at("include_elements").get<bool>();
        }()
                                                                      : false;
        auto info = read_result(get_window(handle),
                                [](const WindowInfo& result)
                                {
                                    json value = window_json(result.window);
                                    value.update({{"x", result.x},
                                                  {"y", result.y},
                                                  {"width", result.width},
                                                  {"height", result.height},
                                                  {"minimized", result.minimized},
                                                  {"maximized", result.maximized}});
                                    return value;
                                });
        if (info.at("error").is_null() && with_elements)
        {
            const auto depth = positive_limit(input, "max_depth", 8, 64);
            const auto count = positive_limit(input, "max_elements", 500, 10000);
            auto elements = list_elements(handle, depth, count);
            if (!elements)
                return outcome_error(*elements.error);
            json output = json::array();
            for (const auto& element : elements.value->elements)
                output.push_back({{"index", element.index},
                                  {"depth", element.depth},
                                  {"reference", reference_json(element.reference)},
                                  {"localized_control_type", element.localized_control_type},
                                  {"enabled", element.enabled},
                                  {"offscreen", element.offscreen}});
            info["value"]["elements"] = std::move(output);
            info["value"]["truncated"] = elements.value->truncated;
        }
        return info;
    }
    if (operation == "list_elements")
    {
        if (!input.contains("window") || input.size() > 3 ||
            (input.size() == 2 && !input.contains("max_depth") && !input.contains("max_elements")) ||
            (input.size() == 3 && (!input.contains("max_depth") || !input.contains("max_elements"))))
            invalid("list_elements accepts only window, max_depth, max_elements");
        const auto handle = window_argument(input);
        const auto depth = positive_limit(input, "max_depth", 8, 64);
        const auto count = positive_limit(input, "max_elements", 500, 10000);
        return read_result(
            list_elements(handle, depth, count),
            [](const Inspection& result)
            {
                json elements = json::array();
                for (const auto& element : result.elements)
                    elements.push_back({{"index", element.index},
                                        {"depth", element.depth},
                                        {"reference", reference_json(element.reference)},
                                        {"localized_control_type", element.localized_control_type},
                                        {"enabled", element.enabled},
                                        {"offscreen", element.offscreen}});
                return json{{"elements", std::move(elements)}, {"truncated", result.truncated}};
            });
    }
    if (operation == "screenshot_window")
        return read_result(
            screenshot_window(window_argument(input)),
            [](const WindowScreenshot& capture)
            {
                return json{
                    {"mime", capture.mime},
                    {"width", capture.width},
                    {"height", capture.height},
                    {"cursor",
                     {{"screen", {{"x", capture.cursor.screen.x}, {"y", capture.cursor.screen.y}}},
                      {"image", {{"x", capture.cursor.image_x}, {"y", capture.cursor.image_y}}},
                      {"relative", {{"x", capture.cursor.relative_x}, {"y", capture.cursor.relative_y}}},
                      {"visible", capture.cursor.visible},
                      {"inside", capture.cursor.inside}}},
                    {"image_url", "data:image/png;base64," + base64_png(capture.bytes)}};
            });
    invalid("Unknown computer_use_v2 operation: " + std::string(operation));
}

json dispatch(const json& request)
{
    object(request, "request");
    const auto operation = string_field(request, "operation");
    if (operation.empty())
        invalid("operation cannot be empty");
    if (request.contains("input"))
        return execute(operation, request.at("input"));
    json input = request;
    input.erase("operation");
    return execute(operation, input);
}

json request_json(std::string_view source)
{
    if (source.size() > 1024 * 1024)
        invalid("Request exceeds 1 MiB");
    try
    {
        return json::parse(source);
    }
    catch (const json::parse_error&)
    {
        invalid("Request must contain valid JSON");
    }
}

// A library error retains exactly its original six HHError fields.
// Bad input is an executable-boundary validation_error, not a fabricated lib error.
json invoke(const json& request)
{
    try
    {
        return dispatch(request);
    }
    catch (const BadRequest& ex)
    {
        return outcome_error({"computer_use_v2_cli", "dispatch", "validation_error", ex.what(), {}, {}});
    }
}

std::string operation_for_tool(std::string_view tool)
{
    static constexpr std::string_view names[] = {
        "ComputerRegisterSession",   "ComputerCancelSession",      "ComputerMovePoint",
        "ComputerLeftClickPoint",    "ComputerRightClickPoint",    "ComputerDoubleClickPoint",
        "ComputerScrollPoint",       "ComputerTypeTextPoint",      "ComputerPressKeyPoint",
        "ComputerDragPoint",         "ComputerMoveElement",        "ComputerLeftClickElement",
        "ComputerRightClickElement", "ComputerDoubleClickElement", "ComputerScrollElement",
        "ComputerTypeTextElement",   "ComputerPressKeyElement",    "ComputerDragElement",
        "ComputerListElements",      "ComputerScanWindows",        "ComputerGetWindow",
        "ComputerScreenshotWindow",
    };
    static constexpr std::string_view operations[] = {
        "register_session",    "cancel_session",       "move_point",     "left_click_point",
        "right_click_point",   "double_click_point",   "scroll_point",   "type_text_point",
        "press_key_point",     "drag_point",           "move_element",   "left_click_element",
        "right_click_element", "double_click_element", "scroll_element", "type_text_element",
        "press_key_element",   "drag_element",         "list_elements",  "scan_windows",
        "get_window",          "screenshot_window",
    };

    for (std::size_t i = 0; i < std::size(names); ++i)
        if (tool == names[i])
            return std::string(operations[i]);
    invalid("Unsupported Computer Use V2 tool: " + std::string(tool));
}

// The Session owns this single unrestricted process throughout its tool
// loop. Registration enables it; cancellation disables it and Session
// immediately closes the process after receiving the correlated result.
// No tool-runtime subprocess is launched per Computer Use action.
json resident_packet(const json& command, const std::vector<std::string>& allowed)
{
    json call = json::object();
    json id;
    std::string name;
    json answer;
    json images = json::array();
    try
    {
        object(command, "command");
        if (!field(command, "command_id").is_number_integer() &&
            !field(command, "command_id").is_number_unsigned())
            invalid("command_id must be an integer");
        call = object(field(command, "tool_call"), "tool_call");
        id = field(call, "id");
        if (!id.is_string() || id.get<std::string>().empty())
            invalid("tool_call.id must be a nonempty string");
        const auto& function = object(field(call, "function"), "tool_call.function");
        name = string_field(function, "name");
        if (std::find(allowed.begin(), allowed.end(), name) == allowed.end())
            invalid("Computer Use tool was not provided in this Session");
        const auto operation = operation_for_tool(name);
        const auto input = request_json(string_field(function, "arguments"));
        json reply = invoke({{"operation", operation}, {"input", input}});
        if (resident_visual && operation == "register_session" && reply.at("error").is_null())
        {
            if (auto ui_error = resident_visual->start())
            {
                (void)cancel_session(); // no active session without its indicator
                reply = {{"value", nullptr}, {"error", std::move(*ui_error)}};
            }
        }
        if (resident_visual && operation == "cancel_session" && reply.at("error").is_null())
            resident_visual->stop();
        if (operation == "screenshot_window" && reply.at("error").is_null())
        {
            images.push_back({{"type", "input_image"}, {"image_url", reply.at("value").at("image_url")}});
            reply["value"].erase("image_url");
        }
        answer = {{"version", 1},
                  {"tool", name},
                  {"call_id", id},
                  {"results", json::array({{{"ok", reply.at("error").is_null()},
                                            {"value", std::move(reply["value"])},
                                            {"error", std::move(reply["error"])}}})}};
    }
    catch (const std::exception& ex)
    {
        const json failure =
            Error{"computer_use_v2_cli", "resident_dispatch", "validation_error", ex.what(), {}, {}};
        answer = {{"version", 1},
                  {"tool", name},
                  {"call_id", id},
                  {"results", json::array({{{"ok", false}, {"value", nullptr}, {"error", failure}}})}};
    }
    // A malformed command_id/tool_call is a protocol error, not a
    // fabricated correlated model tool result.
    if (!command.contains("command_id") || !call.contains("id") || !id.is_string() ||
        id.get<std::string>().empty())
        invalid("Resident Computer Use received an uncorrelatable tool command");
    json content = answer.dump(-1, ' ', false, json::error_handler_t::replace);
    if (!images.empty())
    {
        json parts = json::array({{{"type", "input_text"}, {"text", content}}});
        for (auto& item : images)
            parts.push_back(std::move(item));
        content = std::move(parts);
    }
    return {{"command_id", command.at("command_id")},
            {"tool_call", call},
            {"result", {{"role", "tool"}, {"tool_call_id", id}, {"content", content}}}};
}

int resident_stdin()
{
    detail::enter_resident_session_mode();
    std::string line;
    if (!std::getline(std::cin, line))
        invalid("Resident Computer Use requires a bootstrap line");
    const auto bootstrap = request_json(line);
    object(bootstrap, "bootstrap");
    if (field(bootstrap, "mode") != "stream" || field(bootstrap, "version") != 1)
        invalid("Resident Computer Use requires mode=stream, version=1");
    const auto& definitions = field(bootstrap, "tool_definitions");
    if (!definitions.is_array() || definitions.empty())
        invalid("Resident Computer Use requires tool definitions");
    std::vector<std::string> allowed;
    for (const auto& definition : definitions)
    {
        const auto& function = object(field(object(definition, "tool definition"), "function"), "function");
        auto name = string_field(function, "name");
        (void)operation_for_tool(name); // rejects non-Computer-Use capabilities
        if (std::find(allowed.begin(), allowed.end(), name) != allowed.end())
            invalid("Duplicate Computer Use tool definition");
        allowed.push_back(std::move(name));
    }

    while (std::getline(std::cin, line))
    {
        std::cout << resident_packet(request_json(line), allowed)
                         .dump(-1, ' ', false, json::error_handler_t::replace)
                  << std::endl;
    }
    return 0;
}

int resident_channel(const std::string& endpoint)
{
    if (endpoint.empty() || endpoint.size() > 128 ||
        !std::all_of(endpoint.begin(), endpoint.end(), [](unsigned char ch)
                     { return (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '-'; }))
        invalid("Invalid Computer Use resident endpoint");
    detail::enter_resident_session_mode();
    VisualSession visuals;
    resident_visual = &visuals;
    // ESC in the overlay intentionally ends Computer Use, including its
    // resident process. A client/worker crash does NOT close the UI.
    std::jthread visual_watch(
        [&](std::stop_token stop)
        {
            while (!stop.stop_requested())
            {
                if (auto refresh_error = visuals.refresh_cursor_if_requested())
                {
                    visuals.stop();
                    (void)cancel_session();
                    ExitProcess(1); // never leave active control with an invalid cursor
                }
                if (visuals.exited_unexpectedly())
                {
                    // ExitProcess bypasses C++ stack unwinding: explicitly
                    // destroy the VisualSession cursor RAII scope first.
                    visuals.stop();
                    (void)cancel_session();
                    ExitProcess(0);
                }
                std::this_thread::sleep_for(std::chrono::milliseconds(100));
            }
        });
    // The Computer Use process owns its own Message Hub. It never joins
    // Terminal's channel or relies on a Terminal worker lifetime.
    const std::string pipe = R"(\\.\pipe\)" + endpoint;
    message_hub::Config hub_config;
    hub_config.endpoint = pipe;
    hub_config.workers = 3;
    message_hub::Server hub(hub_config);
    auto started = hub.start();
    if (!started.ok())
        throw std::runtime_error("Computer Use Message Hub startup: " + started.error->message);
    auto receiving = message_hub::Client::connect(pipe);
    if (!receiving.ok())
        throw std::runtime_error("Computer Use Message Hub connect: " + receiving.error->message);
    auto receiver = std::move(*receiving.value);
    auto registered = receiver->register_address("computer." + endpoint + ".commands");
    if (!registered.ok())
        throw std::runtime_error("Computer Use Message Hub register: " + registered.error->message);
    auto sending = message_hub::Client::connect(pipe);
    if (!sending.ok())
        throw std::runtime_error("Computer Use Message Hub sender: " + sending.error->message);
    auto sender = std::move(*sending.value);
    for (;;)
    {
        auto message = receiver->receive(*registered.value);
        if (!message.ok())
            throw std::runtime_error("Computer Use Message Hub receive: " + message.error->message);
        if (message.value->kind != message_hub::MessageKind::data)
            continue;
        std::string reply_address;
        json result;
        try
        {
            const auto request = json::from_cbor(message.value->payload);
            reply_address = string_field(object(request, "hub command"), "reply_address");
            if (reply_address.empty() || reply_address.rfind("computer." + endpoint + ".reply.", 0) != 0)
                invalid("Computer Use reply address does not belong to this resident");
            if (request.is_object() && request.value("type", std::string()) == "ping")
            {
                result = {{"ready", true}};
            }
            else
            {
                const auto& function =
                    object(field(object(field(request, "tool_call"), "tool_call"), "function"),
                           "tool_call.function");
                const auto name = string_field(function, "name");
                result = resident_packet(request, {name});
            }
        }
        catch (const std::exception& error)
        {
            // Preserve the remote error as a real structured packet. The
            // resident survives malformed commands and disconnected peers.
            result = {
                {"error",
                 Error{"computer_use_v2_cli", "resident_channel", "validation_error", error.what(), {}, {}}}};
        }
        if (reply_address.empty())
            continue;
        const auto response = json::to_cbor(result);
        auto sent = sender->send(reply_address, response);
        if (!sent.ok() && result.is_object() && result.contains("tool_call") &&
            result.at("tool_call").is_object() && result.at("tool_call").contains("id") &&
            result.at("tool_call").at("id").is_string())
        {
            // An image that cannot fit a Hub frame must still become a
            // canonical model-visible tool result, not an uncorrelated
            // {error:...} packet rejected by Session's command validator.
            const auto& call = result.at("tool_call");
            const auto id = call.at("id");
            const auto name = call.at("function").at("name");
            const Error failure{
                "computer_use_v2_cli",
                "message_hub_send",
                sent.error->type,
                "Computer Use reply could not be delivered: " + sent.error->message,
                {{{"response_bytes", response.size()}, {"max_frame_bytes", 16 * 1024 * 1024}}},
                {}};
            const json envelope = {
                {"version", 1},
                {"tool", name},
                {"call_id", id},
                {"results", json::array({{{"ok", false}, {"value", nullptr}, {"error", failure}}})}};
            const json recovered = {
                {"command_id", result.at("command_id")},
                {"tool_call", call},
                {"result", {{"role", "tool"}, {"tool_call_id", id}, {"content", envelope.dump()}}}};
            (void)sender->send(reply_address, json::to_cbor(recovered));
        }
    }
}

// Native tool-runtime's existing --toolcall-stdin envelope. Tool runtime
// owns process launch, sandbox, permissions, cancellation and result
// normalization. No separate worker, Broker or session is introduced here.
int toolcall_stdin()
{
    json result = {{"version", 1}, {"results", json::array()}};
    try
    {
        std::string raw(std::istreambuf_iterator<char>{std::cin}, {});
        const auto request = request_json(raw);
        object(request, "toolcall envelope");
        if (field(request, "version") != 1 || !field(request, "call_id").is_string() ||
            string_field(request, "call_id").empty())
            invalid("Expected native toolcall envelope version=1 and nonempty call_id");
        const auto tool = string_field(request, "tool");
        const auto operation = operation_for_tool(tool);
        const auto& arguments = object(field(request, "arguments"), "arguments");
        const auto& requests = field(arguments, "requests");
        if (!requests.is_array() || requests.empty() || requests.size() > 128)
            invalid("arguments.requests must be an array containing 1..128 objects");
        result["tool"] = tool;
        result["call_id"] = request.at("call_id");
        json images = json::array();
        for (const auto& input : requests)
        {
            json reply = invoke({{"operation", operation}, {"input", input}});
            if (operation == "screenshot_window" && reply.at("error").is_null())
            {
                images.push_back({{"type", "input_image"}, {"image_url", reply.at("value").at("image_url")}});
                reply["value"].erase("image_url");
            }
            result["results"].push_back({{"ok", reply.at("error").is_null()},
                                         {"value", std::move(reply["value"])},
                                         {"error", std::move(reply["error"])}});
        }
        if (!images.empty())
        {
            json parts = json::array({{{"type", "input_text"}, {"text", result.dump()}}});
            for (auto& part : images)
                parts.push_back(std::move(part));
            result["content_parts"] = std::move(parts);
        }
    }
    catch (const std::exception& ex)
    {
        result["error"] =
            Error{"computer_use_v2_cli", "toolcall_stdin", "validation_error", ex.what(), {}, {}};
    }
    std::cout << result.dump(-1, ' ', false, json::error_handler_t::replace);
    // The normal tool runtime parses individual results; returning nonzero
    // here would lose the native causes behind a process-error wrapper.
    return 0;
}

int print_result(const json& result)
{
    std::cout << result.dump(-1, ' ', false, json::error_handler_t::replace) << '\n';
    return result.at("error").is_null()
               ? 0
               : (result.at("error").value("type", "") == "validation_error" ? 2 : 1);
}

int run_request(int argc, char** argv)
{
    if (argc == 3 && std::string_view(argv[1]) == "--resident-channel")
        return resident_channel(argv[2]);
    if (argc == 2 && std::string_view(argv[1]) == "--resident-stdin")
        return resident_stdin();
    if (argc == 2 && std::string_view(argv[1]) == "--toolcall-stdin")
        return toolcall_stdin();
    if (argc == 2 && std::string_view(argv[1]) == "--help")
    {
        std::cout
            << "computer_use_v2: --request-stdin | --jsonl | --request-json <JSON> | <operation> "
               "[input-JSON] | --help\n"
            << "Register first: register_session {}. End session: cancel_session {}.\n"
            << "Operations: computer_use(window,target,action), scan_windows, get_window, screenshot_window\n"
            << "stdin JSON: {\"operation\":\"scan_windows\",\"input\":{\"visible_only\":true}}\n"
            << "HWNDs are decimal strings; target={point:{x,y}} or {element:<UIA reference>}.\n"
            << "action=null to move only, otherwise "
               "{type:left|right|double_click|scroll|text|press_key|drag}.\n"
            << "Direct argv: computer_use_v2 <window> <target-json> <action-json>.\n";
        return 0;
    }
    if (argc == 2 &&
        (std::string_view(argv[1]) == "--request-stdin" || std::string_view(argv[1]) == "--jsonl"))
    {
        const bool multiple = std::string_view(argv[1]) == "--jsonl";
        std::string line;
        bool consumed = false;
        int status = 0;
        while (std::getline(std::cin, line))
        {
            consumed = true;
            try
            {
                status |= print_result(invoke(request_json(line)));
            }
            catch (const std::exception& ex)
            {
                status |= print_result(outcome_error(
                    {"computer_use_v2_cli", "parse_request", "validation_error", ex.what(), {}, {}}));
            }
            if (!multiple)
                return status;
        }
        if (!consumed)
            invalid("stdin requires a JSON request line");
        return status;
    }
    // Direct positional form: computer_use_v2 <window> <target-json> <action-json>.
    // The named toolcall and JSON request forms use the same three input fields.
    if (argc == 4)
    {
        const json input = {
            {"window", argv[1]}, {"target", request_json(argv[2])}, {"action", request_json(argv[3])}};
        return print_result(invoke({{"operation", "computer_use"}, {"input", input}}));
    }
    if (argc == 3 && std::string_view(argv[1]) == "--request-json")
        return print_result(invoke(request_json(argv[2])));
    if (argc == 2 || argc == 3)
    {
        const json input = argc == 3 ? request_json(argv[2]) : json::object();
        return print_result(invoke({{"operation", argv[1]}, {"input", input}}));
    }
    invalid("Usage: computer_use_v2 --request-stdin | --jsonl | --request-json <JSON> | <operation> "
            "[input-JSON]");
}
} // namespace

namespace computer_use_cli
{
int run(int argc, char** argv)
{
    try
    {
        return run_request(argc, argv);
    }
    catch (const BadRequest& ex)
    {
        return print_result(
            outcome_error({"computer_use_v2_cli", "arguments", "validation_error", ex.what(), {}, {}}));
    }
    catch (const std::exception& ex)
    {
        return dispatch_error(ex.what());
    }
}
} // namespace computer_use_cli

namespace computer_use_cli
{
int dispatch_error(const char* message)
{
    return print_result(outcome_error({"computer_use_v2_cli", "dispatch", "exception", message, {}, {}}));
}
} // namespace computer_use_cli

std::optional<nlohmann::json> VisualSession::start()
{
    std::lock_guard lock(mutex_);
    if (active_ && process_ && WaitForSingleObject(process_, 0) == WAIT_TIMEOUT)
        return std::nullopt;
    // No replacement of an unresponsive overlay: fail instead of leaving
    // multiple global hooks / duplicated edge indicators on the desktop.
    if (active_)
        return failure("start_visual_session", "Previous Computer Use overlay exited unexpectedly",
                       ERROR_PROCESS_ABORTED);

    const auto directory = module_directory();
    if (directory.empty())
        return failure("GetModuleFileNameW", "Cannot locate the Computer Use executable", GetLastError());
    const auto executable = directory / L"computer_use_overlay" / L"RippleOverlay.exe";
    if (GetFileAttributesW(executable.c_str()) == INVALID_FILE_ATTRIBUTES)
        return failure("start_visual_session", "Computer Use overlay executable is missing",
                       ERROR_FILE_NOT_FOUND);

    // The RAII lease owns the complete Extra Large .cur/.ani scheme for this
    // Computer Use registration. Every ordinary teardown/registration failure
    // returns the user's configured Windows cursor scheme.
    auto theme = computer_use_v2::set_cursor_theme();
    if (!theme)
        return nlohmann::json(*theme.error);
    cursor_.emplace(std::move(*theme.value));
    wchar_t temp[MAX_PATH + 2]{};
    const DWORD size = GetTempPathW(MAX_PATH + 2, temp);
    if (!size || size >= MAX_PATH + 2)
    {
        cursor_.reset();
        return failure("GetTempPathW", "Cannot locate overlay control directory", GetLastError());
    }
    const auto prefix =
        std::filesystem::path(temp) / (L"hh-computer-use-ui-" + std::to_wstring(GetCurrentProcessId()) +
                                       L"-" + std::to_wstring(GetTickCount64()));
    ready_ = prefix.wstring() + L".ready";
    stop_ = prefix.wstring() + L".stop";
    cancel_ = prefix.wstring() + L".cancel";
    cursor_reset_ = prefix.wstring() + L".cursor-reset";
    log_ = prefix.wstring() + L".log";
    cleanup_path(ready_);
    cleanup_path(stop_);
    cleanup_path(cancel_);
    cleanup_path(cursor_reset_);
    cleanup_path(log_);

    std::wstring command = quote(executable.wstring()) + L" --resident --owner-pid " +
                           std::to_wstring(GetCurrentProcessId()) + L" --ready-file " +
                           quote(ready_.wstring()) + L" --stop-file " + quote(stop_.wstring()) +
                           L" --cancel-file " + quote(cancel_.wstring());
    command += L" --cursor-reset-file " + quote(cursor_reset_.wstring());
    command += L" --log-file " + quote(log_.wstring());
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    PROCESS_INFORMATION info{};
    if (!CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW,
                        nullptr, directory.c_str(), &startup, &info))
    {
        const auto code = GetLastError();
        cursor_.reset();
        return failure("CreateProcessW(overlay)", "Could not start Computer Use graphical overlay", code);
    }
    CloseHandle(info.hThread);
    process_ = info.hProcess;
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(8);
    while (std::chrono::steady_clock::now() < deadline)
    {
        if (GetFileAttributesW(ready_.c_str()) != INVALID_FILE_ATTRIBUTES)
        {
            active_ = true;
            return std::nullopt;
        }
        if (WaitForSingleObject(process_, 0) != WAIT_TIMEOUT)
            break;
        std::this_thread::sleep_for(std::chrono::milliseconds(40));
    }
    (void)TerminateProcess(process_, ERROR_CANCELLED);
    (void)WaitForSingleObject(process_, 2000);
    CloseHandle(process_);
    process_ = nullptr;
    cleanup_path(ready_);
    cleanup_path(stop_);
    cleanup_path(cancel_);
    cleanup_path(cursor_reset_);
    cleanup_path(log_);
    cursor_.reset();
    return failure("start_visual_session", "Computer Use overlay did not become ready", WAIT_TIMEOUT);
}

std::optional<nlohmann::json> VisualSession::refresh_cursor_if_requested()
{
    std::lock_guard lock(mutex_);
    if (!active_ || !cursor_ || cursor_reset_.empty())
        return std::nullopt;
    const bool signalled = GetFileAttributesW(cursor_reset_.c_str()) != INVALID_FILE_ATTRIBUTES;
    // Do not periodically call SetSystemCursor for 14 roles. Applying the
    // theme repeatedly during an active gesture can make its artwork blink.
    // Testing the *currently displayed* cursor for monochrome is not proof
    // that Windows reset the global scheme (applications can set their own
    // per-window cursors). Only an explicit scheme-reset notification repairs.
    if (!signalled)
        return std::nullopt;
    cleanup_path(cursor_reset_);
    auto refreshed = cursor_->refresh_theme();
    if (!refreshed)
        return nlohmann::json(*refreshed.error);
    std::ofstream log(log_, std::ios::app);
    if (log)
        log << "CURSOR_SCHEME_REAPPLIED reason=setting_change\n";
    return std::nullopt;
}
