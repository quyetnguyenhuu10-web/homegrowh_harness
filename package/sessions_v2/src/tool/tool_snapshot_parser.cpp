#include "tool_snapshot_parser.h"

#include <algorithm>
#include <cmath>
#include <string>
#include <string_view>
#include <vector>

namespace sessions_v2::detail
{
    namespace
    {
        using nlohmann::json;

        const json* definition_for(
            std::string_view name,
            const json& definitions)
        {
            if (!definitions.is_array()) return nullptr;
            for (const auto& definition : definitions)
            {
                if (!definition.is_object()) continue;
                const auto function = definition.find("function");
                if (function == definition.end() || !function->is_object()) continue;
                const auto candidate = function->find("name");
                if (candidate == function->end() || !candidate->is_string()) continue;
                if (candidate->get_ref<const std::string&>() == name) return &definition;
            }
            return nullptr;
        }

        json parse_json_prefix(std::string_view input)
        {
            if (input.empty()) return json::object();

            json exact = json::parse(input, nullptr, false);
            if (!exact.is_discarded()) return exact;

            std::string repaired(input);
            std::vector<char> stack;
            bool in_string = false;
            bool escaped = false;

            for (const char value : input)
            {
                if (in_string)
                {
                    if (escaped)
                    {
                        escaped = false;
                        continue;
                    }
                    if (value == '\\')
                    {
                        escaped = true;
                        continue;
                    }
                    if (value == '"') in_string = false;
                    continue;
                }

                if (value == '"')
                {
                    in_string = true;
                    continue;
                }
                if (value == '{' || value == '[')
                {
                    stack.push_back(value);
                    continue;
                }
                if (value == '}' && !stack.empty() && stack.back() == '{')
                {
                    stack.pop_back();
                    continue;
                }
                if (value == ']' && !stack.empty() && stack.back() == '[')
                    stack.pop_back();
            }

            if (escaped) repaired.push_back('\\');
            if (in_string) repaired.push_back('"');

            auto last_non_space = [&]() -> char
            {
                for (auto it = repaired.rbegin(); it != repaired.rend(); ++it)
                    if (*it != ' ' && *it != '\t' && *it != '\r' && *it != '\n') return *it;
                return '\0';
            };

            const char tail = last_non_space();
            if (tail == ':') repaired += "null";
            else if (tail == ',' && !stack.empty())
            {
                if (stack.back() == '{') repaired += "\"__pending__\":null";
                else repaired += "null";
            }

            for (auto it = stack.rbegin(); it != stack.rend(); ++it)
                repaired.push_back(*it == '{' ? '}' : ']');

            json parsed = json::parse(repaired, nullptr, false);
            return parsed.is_discarded() ? json::object() : parsed;
        }

        json default_value(const json& schema);

        json materialize(const json& schema, const json* candidate)
        {
            if (!schema.is_object()) return candidate == nullptr ? json(nullptr) : *candidate;

            const auto enumeration = schema.find("enum");
            if (enumeration != schema.end() && enumeration->is_array() && !enumeration->empty())
            {
                if (candidate != nullptr)
                {
                    for (const auto& item : *enumeration)
                        if (item == *candidate) return *candidate;
                }
                return enumeration->front();
            }

            const auto type = schema.find("type");
            const std::string_view expected = type != schema.end() && type->is_string()
                ? std::string_view(type->get_ref<const std::string&>())
                : std::string_view{};

            if (expected == "object" || (expected.empty() && schema.contains("properties")))
            {
                const json* source = candidate != nullptr && candidate->is_object() ? candidate : nullptr;
                json result = json::object();
                const auto properties = schema.find("properties");
                const auto required = schema.find("required");

                if (properties != schema.end() && properties->is_object())
                {
                    for (auto item = properties->begin(); item != properties->end(); ++item)
                    {
                        const bool present = source != nullptr && source->contains(item.key());
                        bool needed = false;
                        if (required != schema.end() && required->is_array())
                        {
                            needed = std::any_of(required->begin(), required->end(), [&](const json& value)
                            {
                                return value.is_string() && value.get_ref<const std::string&>() == item.key();
                            });
                        }
                        if (!present && !needed) continue;
                        const json* value = present ? &source->at(item.key()) : nullptr;
                        result[item.key()] = materialize(item.value(), value);
                    }
                }

                const auto additional = schema.find("additionalProperties");
                const bool allow_extra = additional == schema.end()
                    || !additional->is_boolean()
                    || additional->get<bool>();
                if (allow_extra && source != nullptr)
                {
                    for (auto item = source->begin(); item != source->end(); ++item)
                        if (!result.contains(item.key())) result[item.key()] = item.value();
                }
                return result;
            }

            if (expected == "array")
            {
                json result = json::array();
                const auto items = schema.find("items");
                if (candidate != nullptr && candidate->is_array())
                {
                    for (const auto& value : *candidate)
                        result.push_back(items != schema.end() ? materialize(*items, &value) : value);
                }
                const auto minimum = schema.find("minItems");
                const std::size_t min_items = minimum != schema.end()
                    && minimum->is_number_integer()
                    && minimum->get<std::int64_t>() >= 0
                    ? static_cast<std::size_t>(minimum->get<std::int64_t>())
                    : 0;
                while (result.size() < min_items)
                    result.push_back(items != schema.end() ? default_value(*items) : json(nullptr));
                return result;
            }

            if (expected == "string")
            {
                if (candidate != nullptr && candidate->is_string()) return *candidate;
                const auto minimum = schema.find("minLength");
                const std::size_t length = minimum != schema.end()
                    && minimum->is_number_integer()
                    && minimum->get<std::int64_t>() >= 0
                    ? static_cast<std::size_t>(minimum->get<std::int64_t>())
                    : 0;
                return std::string(length, ' ');
            }
            if (expected == "integer")
            {
                if (candidate != nullptr && (candidate->is_number_integer() || candidate->is_number_unsigned())) return *candidate;
                const auto minimum = schema.find("minimum");
                return minimum != schema.end() && minimum->is_number() ? json(static_cast<std::int64_t>(std::ceil(minimum->get<double>()))) : json(0);
            }
            if (expected == "number")
            {
                if (candidate != nullptr && candidate->is_number()) return *candidate;
                const auto minimum = schema.find("minimum");
                return minimum != schema.end() && minimum->is_number() ? *minimum : json(0);
            }
            if (expected == "boolean")
                return candidate != nullptr && candidate->is_boolean() ? *candidate : json(false);
            if (expected == "null") return nullptr;

            return candidate == nullptr ? json(nullptr) : *candidate;
        }

        json default_value(const json& schema)
        {
            const auto value = schema.is_object() ? schema.find("default") : schema.end();
            if (schema.is_object() && value != schema.end()) return *value;
            return materialize(schema, nullptr);
        }

        json parsed_arguments(const json& function)
        {
            const auto arguments = function.find("arguments");
            if (arguments == function.end()) return json::object();
            if (arguments->is_object() || arguments->is_array()) return *arguments;
            if (!arguments->is_string()) return json::object();
            return parse_json_prefix(arguments->get_ref<const std::string&>());
        }
    }

    std::optional<nlohmann::json> parse_tool_snapshot(
        const nlohmann::json& streamed_call,
        const nlohmann::json& tool_definitions,
        std::uint64_t tool_index)
    {
        if (!streamed_call.is_object()) return std::nullopt;
        const auto function = streamed_call.find("function");
        if (function == streamed_call.end() || !function->is_object()) return std::nullopt;
        const auto name = function->find("name");
        if (name == function->end() || !name->is_string() || name->get_ref<const std::string&>().empty())
            return std::nullopt;

        const auto* definition = definition_for(name->get_ref<const std::string&>(), tool_definitions);
        if (definition == nullptr) return std::nullopt;
        const auto& parameters = definition->at("function").at("parameters");

        const auto raw_arguments = parsed_arguments(*function);
        const auto arguments = materialize(parameters, &raw_arguments);

        std::string id = "snapshot-" + std::to_string(tool_index);
        const auto source_id = streamed_call.find("id");
        if (source_id != streamed_call.end() && source_id->is_string()
            && !source_id->get_ref<const std::string&>().empty())
            id = source_id->get<std::string>();

        return nlohmann::json{
            {"id", std::move(id)},
            {"type", "function"},
            {"function", {
                {"name", name->get<std::string>()},
                {"arguments", arguments.dump()}
            }}
        };
    }
}
