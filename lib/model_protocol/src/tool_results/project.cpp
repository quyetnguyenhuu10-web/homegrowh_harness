#include <model_protocol>

#include <cstdint>
#include <exception>
#include <string>
#include <string_view>
#include <utility>

namespace model_protocol::tool_results
{
    namespace
    {
        using json = nlohmann::json;

        struct RuleFailure
        {
            Error error;
        };

        Error make_error(std::string_view operation, std::string_view type,
                         std::string_view message, json&& facts = json::object())
        {
            json::array_t data;
            data.push_back(std::move(facts));
            return {"model_protocol", std::string(operation), std::string(type),
                    std::string(message), std::move(data), {}};
        }

        [[noreturn]] void reject(std::string_view message, json&& facts)
        {
            throw RuleFailure{make_error("validate_tool_result_rules", "validation_error",
                                         message, std::move(facts))};
        }

        bool nonnegative_integer(const json& value)
        {
            return value.is_number_unsigned()
                || (value.is_number_integer() && value.get<std::int64_t>() >= 0);
        }

        const json& required(const json& object, const char* key)
        {
            if (!object.is_object() || !object.contains(key))
                reject("Required tool-result rule field is missing", {{"field", key}});
            return object.at(key);
        }

        void validate_path(const json& path)
        {
            if (!path.is_array())
                reject("Tool-result path must be an array", {{"path", path}});
            for (const auto& step : path)
                if (!step.is_string() && !nonnegative_integer(step))
                    reject("Path steps must be strings or nonnegative indices", {{"step", step}});
        }

        bool known_type(const json& value)
        {
            return value.is_string() && (value == "null" || value == "boolean"
                || value == "number" || value == "string" || value == "array" || value == "object");
        }

        void validate_condition(const json& condition)
        {
            validate_path(required(condition, "path"));
            if (condition.size() != 2)
                reject("A predicate requires a path and one operator", {{"condition", condition}});
            for (auto it = condition.begin(); it != condition.end(); ++it)
            {
                if (it.key() == "path" || it.key() == "equals")
                    continue;
                if ((it.key() == "exists" && it->is_boolean())
                    || (it.key() == "type" && known_type(*it))
                    || (it.key() == "length" && nonnegative_integer(*it)))
                    continue;
                reject("Unknown or invalid tool-result predicate", {{"condition", condition}});
            }
        }

        void validate_configuration(const json& configuration)
        {
            const auto& rules = required(configuration, "rules");
            const auto& fields = required(configuration, "remove_fields");
            if (configuration.size() != 2 || !rules.is_array() || !fields.is_array())
                reject("Tool-result configuration requires rules and remove_fields arrays", {});
            for (const auto& field : fields)
                if (!field.is_string())
                    reject("Removed field names must be strings", {{"field", field}});
            for (const auto& rule : rules)
            {
                const auto& conditions = required(rule, "when");
                validate_path(required(rule, "text"));
                if (rule.size() != 2 || !conditions.is_array())
                    reject("Tool-result rule requires when array and text path", {{"rule", rule}});
                for (const auto& condition : conditions)
                    validate_condition(condition);
            }
        }

        // A missing path differs from a present JSON null.
        const json* selected(const json& input, const json& path)
        {
            const json* value = &input;
            for (const auto& step : path)
            {
                if (step.is_string())
                {
                    if (!value->is_object()) return nullptr;
                    const auto found = value->find(step.get_ref<const std::string&>());
                    if (found == value->end()) return nullptr;
                    value = &*found;
                }
                else
                {
                    if (!value->is_array()) return nullptr;
                    const auto index = step.get<std::uint64_t>();
                    if (index >= value->size()) return nullptr;
                    value = &(*value)[static_cast<json::size_type>(index)];
                }
            }
            return value;
        }

        bool has_type(const json& value, const json& expected)
        {
            if (expected == "number") return value.is_number();
            return expected == value.type_name();
        }

        bool accepts(const json& condition, const json& input)
        {
            const auto* value = selected(input, condition.at("path"));
            if (condition.contains("exists"))
                return (value != nullptr) == condition.at("exists").get<bool>();
            if (!value) return false;
            if (condition.contains("equals"))
                return *value == condition.at("equals");
            if (condition.contains("type"))
                return has_type(*value, condition.at("type"));
            return value->is_array() && value->size() == condition.at("length").get<std::uint64_t>();
        }

        bool matches(const json& rule, const json& input)
        {
            for (const auto& condition : rule.at("when"))
                if (!accepts(condition, input)) return false;
            return true;
        }

        bool remove_fields(json& value, const json& fields)
        {
            bool changed = false;
            if (value.is_object())
            {
                for (const auto& field : fields)
                    changed = value.erase(field.get_ref<const std::string&>()) != 0 || changed;
                for (auto& entry : value.items())
                    changed = remove_fields(entry.value(), fields) || changed;
            }
            else if (value.is_array())
            {
                for (auto& entry : value)
                    changed = remove_fields(entry, fields) || changed;
            }
            return changed;
        }
    }

    Result<void> validate(const json& configuration)
    {
        try
        {
            validate_configuration(configuration);
            return Result<void>::success();
        }
        catch (RuleFailure& failure)
        {
            return Result<void>::failure(std::move(failure.error));
        }
        catch (const json::exception& exception)
        {
            return Result<void>::failure(make_error("validate_tool_result_rules", "json_error",
                exception.what(), {{"id", exception.id}}));
        }
        catch (const std::exception& exception)
        {
            return Result<void>::failure(make_error("validate_tool_result_rules", "exception_error",
                exception.what()));
        }
        catch (...)
        {
            return Result<void>::failure(make_error("validate_tool_result_rules", "unknown_exception", ""));
        }
    }

    Result<std::string> project(const json& configuration, std::string_view content)
    {
        auto checked = validate(configuration);
        if (!checked) return Result<std::string>::failure(std::move(*checked.error));
        try
        {
            auto input = json::parse(content, nullptr, false);
            if (input.is_discarded())
                return Result<std::string>::success(std::string(content));
            const auto& rules = configuration.at("rules");
            for (json::size_type index = 0; index < rules.size(); ++index)
            {
                const auto& rule = rules[index];
                if (!matches(rule, input)) continue;
                const auto* text = selected(input, rule.at("text"));
                if (!text || !text->is_string())
                    return Result<std::string>::failure(make_error("project_tool_result", "validation_error",
                        "Matched text path must select a string",
                        {{"rule_index", index}, {"path", rule.at("text")}, {"missing", text == nullptr}}));
                return Result<std::string>::success(text->get<std::string>());
            }
            if (remove_fields(input, configuration.at("remove_fields")))
                return Result<std::string>::success(input.dump());
            return Result<std::string>::success(std::string(content));
        }
        catch (const json::exception& exception)
        {
            return Result<std::string>::failure(make_error("project_tool_result", "json_error",
                exception.what(), {{"id", exception.id}}));
        }
        catch (const std::exception& exception)
        {
            return Result<std::string>::failure(make_error("project_tool_result", "exception_error", exception.what()));
        }
        catch (...)
        {
            return Result<std::string>::failure(make_error("project_tool_result", "unknown_exception", ""));
        }
    }
}
