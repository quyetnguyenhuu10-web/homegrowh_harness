#include "tool_rule.h"

#include "../error/error.h"
#include "../platform/platform.h"

#include <algorithm>
#include <iterator>
#include <utility>
#include <vector>

namespace tool_runtime::detail
{
    namespace
    {
        using json = nlohmann::json;

        Result<json> invalid(std::string_view path, std::string_view message, const json& value)
        {
            return Result<json>::failure(make_error(
                "extract_tool_call", "validation_error", message,
                {{"path", path}, {"value", value}}));
        }

        // Path segments are JSON object keys (strings) or array indexes
        // (nonnegative integers). No provider field names are hardcoded.
        Result<json> field(const json& value, const json& path)
        {
            if (!path.is_array())
                return invalid("path", "Selector must be an array", path);
            const json* current = &value;
            for (const auto& part : path)
            {
                if (part.is_string() && current->is_object())
                {
                    const auto found = current->find(part.get_ref<const std::string&>());
                    if (found == current->end())
                        return Result<json>::success(nullptr);
                    current = &*found;
                }
                else if (part.is_number_unsigned() && current->is_array())
                {
                    const auto index = part.get<std::size_t>();
                    if (index >= current->size())
                        return Result<json>::success(nullptr);
                    current = &(*current)[index];
                }
                else if ((part.is_string() || part.is_number_unsigned()))
                    return Result<json>::success(nullptr);
                else
                    return invalid("path", "Selector steps must be strings or nonnegative indexes", part);
            }
            return Result<json>::success(json(*current));
        }

        Result<json> required_field(const json& source, const json& rule, std::string_view key)
        {
            if (!rule.is_object() || !rule.contains(key.data())
                || !rule.at(key.data()).is_array() || rule.at(key.data()).empty())
                return invalid(key, "Required selector is missing or empty", rule);
            return field(source, rule.at(key.data()));
        }

        Result<bool> matches(const json& source, const json& config)
        {
            if (!config.is_object() || !config.contains("path")
                || !config.at("path").is_array() || config.at("path").empty()
                || !config.contains("equals"))
                return Result<bool>::failure(make_error(
                    "extract_tool_call", "validation_error", "Invalid field predicate",
                    {{"predicate", config}}));
            auto selected = field(source, config.at("path"));
            if (selected.error) return Result<bool>::failure(std::move(*selected.error));
            return Result<bool>::success(*selected.value == config.at("equals"));
        }

        Result<json> canonical(const json& item, const json& rule)
        {
            auto id = required_field(item, rule, "id");
            if (id.error) return Result<json>::failure(std::move(*id.error));
            auto name = required_field(item, rule, "name");
            if (name.error) return Result<json>::failure(std::move(*name.error));
            auto args = required_field(item, rule, "arguments");
            if (args.error) return args;
            if (!id.value->is_string() || id.value->get_ref<const std::string&>().empty())
                return invalid("id", "Tool call id must be a nonempty string", *id.value);
            if (!name.value->is_string() || name.value->get_ref<const std::string&>().empty())
                return invalid("name", "Tool name must be a nonempty string", *name.value);
            if (args.value->is_string())
            {
                auto parsed = parse_json(args.value->get_ref<const std::string&>(), "parse_tool_arguments");
                if (parsed.error) return parsed;
                args = std::move(parsed);
            }
            if (!args.value->is_object() && !args.value->is_array())
                return invalid("arguments", "Tool arguments must be a JSON object or array", *args.value);
            return Result<json>::success({
                {"id", std::move(*id.value)}, {"type", "function"},
                {"function", {{"name", std::move(*name.value)}, {"arguments", args.value->dump()}}}
            });
        }

        Result<std::vector<json>> completed(const json& source, const json& rule)
        {
            auto items = required_field(source, rule, "items");
            if (items.error) return Result<std::vector<json>>::failure(std::move(*items.error));
            if (items.value->is_null()) return Result<std::vector<json>>::success({});
            if (!items.value->is_array())
                return Result<std::vector<json>>::failure(make_error(
                    "extract_tool_call", "validation_error", "Tool items must be an array",
                    {{"items", *items.value}}));
            std::vector<json> calls;
            for (const auto& item : *items.value)
            {
                if (rule.contains("where"))
                {
                    auto match = matches(item, rule.at("where"));
                    if (match.error) return Result<std::vector<json>>::failure(std::move(*match.error));
                    if (!*match.value) continue;
                }
                auto call = canonical(item, rule);
                if (call.error) return Result<std::vector<json>>::failure(std::move(*call.error));
                calls.push_back(std::move(*call.value));
            }
            return Result<std::vector<json>>::success(std::move(calls));
        }

        Result<std::vector<json>> completed_items(const json& events, const json& rule)
        {
            if (!events.is_array())
                return Result<std::vector<json>>::failure(make_error(
                    "extract_tool_call", "validation_error", "Stream requires an array of decoded events"));
            if (!rule.contains("event") || !rule.contains("where"))
                return Result<std::vector<json>>::failure(make_error(
                    "extract_tool_call", "validation_error", "Completed item stream requires event and item predicates"));
            std::vector<json> calls;
            for (const auto& event : events)
            {
                auto event_match = matches(event, rule.at("event"));
                if (event_match.error) return Result<std::vector<json>>::failure(std::move(*event_match.error));
                if (!*event_match.value) continue;
                auto item = required_field(event, rule, "item");
                if (item.error) return Result<std::vector<json>>::failure(std::move(*item.error));
                auto item_match = matches(*item.value, rule.at("where"));
                if (item_match.error) return Result<std::vector<json>>::failure(std::move(*item_match.error));
                if (!*item_match.value) continue;
                auto call = canonical(*item.value, rule);
                if (call.error) return Result<std::vector<json>>::failure(std::move(*call.error));
                calls.push_back(std::move(*call.value));
            }
            return Result<std::vector<json>>::success(std::move(calls));
        }

        struct Accumulated
        {
            json key;
            std::string id;
            std::string name;
            std::string arguments;
            bool id_seen = false;
            bool name_seen = false;
        };

        Result<std::vector<json>> delta_batch(const json& events, const json& rule)
        {
            if (!events.is_array() || !rule.contains("finish_when"))
                return Result<std::vector<json>>::failure(make_error(
                    "extract_tool_call", "validation_error",
                    "Indexed delta stream requires event array and finish_when"));
            std::vector<Accumulated> calls;
            bool finished = false;
            for (const auto& event : events)
            {
                auto finish = matches(event, rule.at("finish_when"));
                if (finish.error) return Result<std::vector<json>>::failure(std::move(*finish.error));
                if (*finish.value)
                {
                    if (finished)
                        return Result<std::vector<json>>::failure(make_error(
                            "extract_tool_call", "protocol_error", "Duplicate stream finish"));
                    finished = true;
                    continue;
                }
                auto deltas = required_field(event, rule, "items");
                if (deltas.error) return Result<std::vector<json>>::failure(std::move(*deltas.error));
                if (deltas.value->is_null()) continue;
                if (!deltas.value->is_array())
                    return Result<std::vector<json>>::failure(make_error(
                        "extract_tool_call", "validation_error", "Delta collection must be an array"));
                if (finished && !deltas.value->empty())
                    return Result<std::vector<json>>::failure(make_error(
                        "extract_tool_call", "protocol_error", "Tool delta arrived after stream finish"));
                for (const auto& fragment : *deltas.value)
                {
                    auto key = required_field(fragment, rule, "call_key");
                    if (key.error) return Result<std::vector<json>>::failure(std::move(*key.error));
                    if (!key.value->is_string() && !key.value->is_number_unsigned())
                        return Result<std::vector<json>>::failure(make_error(
                            "extract_tool_call", "validation_error", "Call key must be string or unsigned index"));
                    auto found = std::find_if(calls.begin(), calls.end(),
                        [&](const Accumulated& call) { return call.key == *key.value; });
                    if (found == calls.end())
                    {
                        calls.push_back(Accumulated{std::move(*key.value)});
                        found = std::prev(calls.end());
                    }
                    auto id = required_field(fragment, rule, "id");
                    if (id.error) return Result<std::vector<json>>::failure(std::move(*id.error));
                    auto name = required_field(fragment, rule, "name");
                    if (name.error) return Result<std::vector<json>>::failure(std::move(*name.error));
                    auto args = required_field(fragment, rule, "arguments");
                    if (args.error) return Result<std::vector<json>>::failure(std::move(*args.error));
                    if (!id.value->is_null())
                    {
                        if (!id.value->is_string() || id.value->get_ref<const std::string&>().empty()
                            || (found->id_seen && found->id != *id.value))
                            return Result<std::vector<json>>::failure(make_error(
                                "extract_tool_call", "protocol_error", "Conflicting or invalid tool call ID"));
                        found->id = id.value->get<std::string>();
                        found->id_seen = true;
                    }
                    if (!name.value->is_null())
                    {
                        if (!name.value->is_string() || name.value->get_ref<const std::string&>().empty()
                            || (found->name_seen && found->name != *name.value))
                            return Result<std::vector<json>>::failure(make_error(
                                "extract_tool_call", "protocol_error", "Conflicting or invalid tool name"));
                        found->name = name.value->get<std::string>();
                        found->name_seen = true;
                    }
                    if (!args.value->is_null())
                    {
                        if (!args.value->is_string())
                            return Result<std::vector<json>>::failure(make_error(
                                "extract_tool_call", "validation_error", "Argument delta must be a string"));
                        found->arguments += args.value->get_ref<const std::string&>();
                    }
                }
            }
            if (!finished)
                return Result<std::vector<json>>::failure(make_error(
                    "extract_tool_call", "protocol_error", "Tool stream has not finished"));
            std::vector<json> result;
            for (const auto& call : calls)
            {
                if (!call.id_seen || !call.name_seen)
                    return Result<std::vector<json>>::failure(make_error(
                        "extract_tool_call", "protocol_error", "Tool stream is missing identity"));
                auto normalized = canonical(
                    {{"id", call.id}, {"name", call.name}, {"arguments", call.arguments}},
                    {{"id", json::array({"id"})}, {"name", json::array({"name"})},
                     {"arguments", json::array({"arguments"})}});
                if (normalized.error) return Result<std::vector<json>>::failure(std::move(*normalized.error));
                result.push_back(std::move(*normalized.value));
            }
            return Result<std::vector<json>>::success(std::move(result));
        }
    }

    Result<json> load_tool_rule(const std::filesystem::path& path)
    {
        std::error_code code;
        const bool regular = std::filesystem::is_regular_file(path, code);
        if (code)
            return Result<json>::failure(make_system_error(
                "load_tool_rule", "std::filesystem::is_regular_file", code,
                {{"path", path_text(path)}}));
        if (!regular)
            return Result<json>::failure(make_error(
                "load_tool_rule", "validation_error", "Tool rule path must be a regular JSON file",
                {{"path", path_text(path)}}));
        auto parsed = read_json_file(path, "load_tool_rule");
        if (parsed.error) return parsed;
        if (!parsed.value->is_object())
            return invalid("tool_rule", "Tool rule document must be an object", *parsed.value);
        return parsed;
    }

    Result<json> extract_tool_call(
        const json& response, const json& rules, std::string_view endpoint,
        const std::optional<std::size_t>& tool_index)
    {
        try
        {
            if (endpoint.empty())
                return invalid("endpoint", "Endpoint rule key must not be empty", std::string(endpoint));
            if (!rules.is_object() || !rules.contains(endpoint.data())
                || !rules.at(endpoint.data()).is_object())
                return invalid("endpoint", "Missing endpoint rule", rules);
            const auto& definition = rules.at(endpoint.data());
            Result<std::vector<json>> candidates;
            if (response.is_array())
            {
                if (!definition.contains("stream") || !definition.at("stream").is_object())
                    return invalid("stream", "Missing stream rule", definition);
                const auto& rule = definition.at("stream");
                if (!rule.contains("mode") || !rule.at("mode").is_string())
                    return invalid("stream.mode", "Missing stream mode", rule);
                const auto& mode = rule.at("mode").get_ref<const std::string&>();
                if (mode == "indexed_delta_batch") candidates = delta_batch(response, rule);
                else if (mode == "completed_item") candidates = completed_items(response, rule);
                else return invalid("stream.mode", "Unknown stream mode", mode);
            }
            else
            {
                if (!definition.contains("completed") || !definition.at("completed").is_object())
                    return invalid("completed", "Missing completed rule", definition);
                candidates = completed(response, definition.at("completed"));
            }
            if (candidates.error) return Result<json>::failure(std::move(*candidates.error));
            if (!tool_index && candidates.value->size() != 1)
                return invalid("tool_index", "Expected exactly one approved tool call; select tool_index for multiple calls",
                    {{"count", candidates.value->size()}});
            const std::size_t selected = tool_index.value_or(0);
            if (selected >= candidates.value->size())
                return invalid("tool_index", "Selected tool index is out of range",
                    {{"index", selected}, {"count", candidates.value->size()}});
            return Result<json>::success(std::move((*candidates.value)[selected]));
        }
        catch (...)
        {
            return Result<json>::failure(current_exception_error("extract_tool_call"));
        }
    }
}
