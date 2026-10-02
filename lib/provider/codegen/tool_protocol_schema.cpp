#include "tool_protocol_schema.h"
#include "../src/error/capture.h"
#include <limits>
#include <set>

namespace
{
    using Json = nlohmann::ordered_json;
    using Check = provider::Result<void>;
    Check invalid(const std::string& path, std::string_view message, const Json& payload)
    {
        return Check::failure(provider::error_detail::make_error("validate_schema", "schema_error",
            message, {{{"path", path}, {"payload", payload}}}));
    }
    Check object_keys(const Json& value, const std::string& path, const std::set<std::string>& allowed)
    {
        if (!value.is_object()) return invalid(path, "Expected an object", value);
        for (const auto& [key, item] : value.items())
            if (!allowed.contains(key)) return invalid(path + "." + key, "Unknown protocol property", item);
        return Check::success();
    }
    Check path_steps(const Json& value, const std::string& path, bool each)
    {
        if (!value.is_array()) return invalid(path, "Path must be an array", value);
        for (const auto& step : value)
        {
            if (step.is_string() && (each || step != "*")) continue;
            if (step.is_number_integer() && !step.is_boolean()
                && (step.is_number_unsigned() || step.get<std::int64_t>() >= 0)
                && step.get<std::uint64_t>() <= (std::numeric_limits<std::size_t>::max)()) continue;
            return invalid(path, "Path step must be a key, nonnegative array index, or selector wildcard", step);
        }
        return Check::success();
    }
    const std::set<std::string> fields{"id", "type", "name", "arguments"};
    Check rule(const Json& value, const std::string& path)
    {
        auto keys = object_keys(value, path, {"select", "identity", "when", "fields", "end"});
        if (!keys) return keys;
        if (!value.contains("select") || !value.contains("identity"))
            return invalid(path, "Rule requires select and identity", value);
        auto selected = path_steps(value.at("select"), path + ".select", true);
        if (!selected) return selected;
        auto identity = object_keys(value.at("identity"), path + ".identity", {"path"});
        if (!identity) return identity;
        if (!value.at("identity").contains("path")) return invalid(path + ".identity", "Identity requires a path", value.at("identity"));
        auto identity_path = path_steps(value.at("identity").at("path"), path + ".identity.path", false);
        if (!identity_path) return identity_path;
        if (value.contains("end") && !value.at("end").is_boolean()) return invalid(path + ".end", "End must be boolean", value.at("end"));
        if (value.contains("when"))
        {
            auto when = object_keys(value.at("when"), path + ".when", {"path", "equals"});
            if (!when) return when;
            if (!value.at("when").contains("path") || !value.at("when").contains("equals"))
                return invalid(path + ".when", "Condition requires path and equals", value.at("when"));
            auto condition = path_steps(value.at("when").at("path"), path + ".when.path", false);
            if (!condition) return condition;
        }
        if (!value.contains("fields") && !value.value("end", false)) return invalid(path, "Rule requires fields or end", value);
        if (!value.contains("fields")) return Check::success();
        auto mapped = object_keys(value.at("fields"), path + ".fields", fields);
        if (!mapped) return mapped;
        if (value.at("fields").empty() && !value.value("end", false)) return invalid(path + ".fields", "Patch rule requires a field", value);
        for (const auto& [name, mapping] : value.at("fields").items())
        {
            const auto location = path + ".fields." + name;
            auto member = object_keys(mapping, location, {"path", "value", "merge"});
            if (!member) return member;
            if (mapping.contains("path") == mapping.contains("value") || !mapping.contains("merge"))
                return invalid(location, "Field requires exactly one of path/value and a merge operation", mapping);
            if (!mapping.at("merge").is_string()
                || !std::set<std::string>{"set_once", "replace", "append", "merge_object"}.contains(mapping.at("merge").get<std::string>()))
                return invalid(location + ".merge", "Unsupported merge operation", mapping.at("merge"));
            if (mapping.contains("path"))
            {
                auto source = path_steps(mapping.at("path"), location + ".path", false);
                if (!source) return source;
            }
        }
        return Check::success();
    }
    Check profile(const Json& value, const std::string& path)
    {
        auto keys = object_keys(value, path, {"version", "ignore", "order", "rules", "completion", "malformed_call"});
        if (!keys) return keys;
        if (!value.contains("version") || !value.at("version").is_number_integer() || value.at("version") != 1)
            return invalid(path + ".version", "Unsupported tool profile version", value);
        if (!value.contains("order") || (value.at("order") != "index" && value.at("order") != "first_seen"))
            return invalid(path + ".order", "Order must be index or first_seen", value);
        if (!value.contains("malformed_call") || value.at("malformed_call") != "defer_to_eof")
            return invalid(path + ".malformed_call", "Malformed calls must be deferred to EOF", value);
        if (value.contains("ignore"))
        {
            if (!value.at("ignore").is_array()) return invalid(path + ".ignore", "Ignore must be an array", value.at("ignore"));
            for (const auto& ignored : value.at("ignore"))
                if (!ignored.is_string()) return invalid(path + ".ignore", "Ignored events must be strings", ignored);
        }
        if (!value.contains("rules") || !value.at("rules").is_array() || value.at("rules").empty())
            return invalid(path + ".rules", "Profile requires a nonempty rule array", value);
        bool has_end = false;
        for (std::size_t i = 0; i < value.at("rules").size(); ++i)
        {
            const auto& item = value.at("rules").at(i);
            auto checked = rule(item, path + ".rules[" + std::to_string(i) + "]");
            if (!checked) return checked;
            has_end = has_end || item.value("end", false);
        }
        if (!value.contains("completion")) return invalid(path + ".completion", "Completion is required", value);
        const auto& completion = value.at("completion");
        auto complete = object_keys(completion, path + ".completion", {"policy", "required"});
        if (!complete) return complete;
        if (!completion.contains("policy") || (completion.at("policy") != "complete_json" && completion.at("policy") != "explicit_end"))
            return invalid(path + ".completion.policy", "Unsupported completion policy", completion);
        if (completion.at("policy") == "explicit_end" && !has_end)
            return invalid(path + ".completion", "Explicit completion requires an end rule", completion);
        if (!completion.contains("required") || !completion.at("required").is_array())
            return invalid(path + ".completion.required", "Required fields must be an array", completion);
        std::set<std::string> required;
        for (const auto& item : completion.at("required"))
            if (!item.is_string() || !fields.contains(item.get<std::string>()) || !required.insert(item.get<std::string>()).second)
                return invalid(path + ".completion.required", "Unknown or duplicate required field", item);
        if (required != fields) return invalid(path + ".completion.required", "Canonical tool calls require id, type, name and arguments", completion);
        return Check::success();
    }
}
provider::Result<void> validate_tool_profiles(const Json& schema)
{
    try
    {
        if (!schema.contains("tool_stream_profiles") || !schema.at("tool_stream_profiles").is_object() || schema.at("tool_stream_profiles").empty())
            return invalid("tool_stream_profiles", "Schema requires tool stream profiles", schema);
        const auto& profiles = schema.at("tool_stream_profiles");
        for (const auto& [name, value] : profiles.items())
        {
            auto checked = profile(value, "tool_stream_profiles." + name);
            if (!checked) return checked;
        }
        for (const auto& entry : schema.at("providers"))
        {
            if (!entry.contains("tool_stream_protocol") || !entry.at("tool_stream_protocol").is_string())
                return invalid("providers.tool_stream_protocol", "Provider requires a profile reference", entry);
            const auto& reference = entry.at("tool_stream_protocol").get_ref<const std::string&>();
            if (!profiles.contains(reference)) return invalid("providers.tool_stream_protocol", "Unknown tool stream profile", entry);
        }
        return Check::success();
    }
    catch (...)
    {
        return Check::failure(provider::error_detail::capture_exception(std::current_exception(), "validate_schema", {{{"schema", schema}}}));
    }
}
