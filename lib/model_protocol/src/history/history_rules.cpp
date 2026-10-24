#include "history_rules.h"

#include <cstdint>
#include <fstream>
#include <iterator>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>

namespace model_protocol::history
{
    namespace
    {
        using json = nlohmann::json;

        // Private interpreter error; no exception crosses the public API.
        using detail::RuleFailure;

        [[noreturn]] void reject(std::string_view message, json data = json::object())
        {
            throw RuleFailure{std::string(message), std::move(data)};
        }

        void expect_object(const json& value, std::string_view location)
        {
            if (!value.is_object())
                reject("History rule must be an object", {{"location", location}});
        }

        const json& required(const json& object, std::string_view field,
                             std::string_view location)
        {
            expect_object(object, location);
            const auto it = object.find(std::string(field));
            if (it == object.end())
                reject("Required history rule field is missing",
                       {{"location", location}, {"field", field}});
            return *it;
        }

        void validate_path(const json& path, std::string_view location)
        {
            if (!path.is_array())
                reject("History selector must be an array", {{"location", location}});
            for (const auto& step : path)
                if (!step.is_string()
                    && !step.is_number_unsigned()
                    && !(step.is_number_integer() && step.get<std::int64_t>() >= 0))
                    reject("History selector steps must be strings or unsigned indices",
                           {{"location", location}, {"step", step}});
        }

        void validate_expr(const json& expression, std::size_t depth,
                           const std::string& location)
        {
            if (depth >= 32)
                reject("History expression nesting limit exceeded",
                       {{"location", location}, {"limit", 32}});
            if (!expression.is_object() || expression.size() != 1)
                reject("History expression must have exactly one operator",
                       {{"location", location}});
            const auto& op = expression.begin().key();
            const auto& value = expression.begin().value();
            if (op == "const") return;
            if (op == "path" || op == "optional_path")
            {
                validate_path(value, location);
                return;
            }
            if (op == "object")
            {
                expect_object(value, location);
                for (auto it = value.begin(); it != value.end(); ++it)
                    validate_expr(it.value(), depth + 1, location + "." + it.key());
                return;
            }
            if (op == "map_if_array")
            {
                expect_object(value, location);
                for (auto it = value.begin(); it != value.end(); ++it)
                    if (it.key() != "source" && it.key() != "cases"
                        && it.key() != "otherwise")
                        reject("Unknown history array mapping option",
                               {{"location", location}, {"option", it.key()}});
                validate_expr(required(value, "source", location), depth + 1,
                              location + ".source");
                const auto& cases = required(value, "cases", location);
                if (!cases.is_array() || cases.empty())
                    reject("History array mapping requires nonempty cases",
                           {{"location", location}});
                for (std::size_t i = 0; i < cases.size(); ++i)
                {
                    const auto case_location = location + ".cases[" + std::to_string(i) + "]";
                    const auto& mapping = cases[i];
                    expect_object(mapping, case_location);
                    if (mapping.size() != 2 || !mapping.contains("when")
                        || !mapping.contains("emit"))
                        reject("History mapping case requires when and emit",
                               {{"location", case_location}});
                    const auto& predicate = required(mapping, "when", case_location);
                    expect_object(predicate, case_location + ".when");
                    if (predicate.size() != 2 || !predicate.contains("path")
                        || !predicate.contains("equals"))
                        reject("History mapping predicate requires path and equals",
                               {{"location", case_location}});
                    validate_path(predicate.at("path"), case_location + ".when.path");
                    validate_expr(mapping.at("emit"), depth + 1,
                                  case_location + ".emit");
                }
                if (value.contains("otherwise"))
                    validate_expr(value.at("otherwise"), depth + 1,
                                  location + ".otherwise");
                return;
            }
            reject("Unknown history expression operator",
                   {{"location", location}, {"operator", op}});
        }

        void validate_action(const json& action, const std::string& location)
        {
            expect_object(action, location);
            for (auto it = action.begin(); it != action.end(); ++it)
                if (it.key() != "emit" && it.key() != "each"
                    && it.key() != "when_present" && it.key() != "when_absent")
                    reject("Unknown history action option",
                           {{"location", location}, {"option", it.key()}});
            if (action.contains("each") && action.contains("when_present"))
                reject("History action cannot combine each and conditional selectors",
                       {{"location", location}});
            validate_expr(required(action, "emit", location), 0, location + ".emit");
            if (action.contains("each"))
                validate_path(action.at("each"), location + ".each");
            if (action.contains("when_present"))
                validate_path(action.at("when_present"), location + ".when_present");
            if (action.contains("when_absent"))
                validate_path(action.at("when_absent"), location + ".when_absent");
        }

        const json& rules_for_endpoint_impl(const json& configuration,
                                       std::string_view endpoint)
        {
            if (!configuration.is_object() || endpoint.empty())
                reject("History configuration must contain endpoint objects",
                       {{"endpoint", endpoint}});
            const auto it = configuration.find(std::string(endpoint));
            if (it == configuration.end() || !it->is_object())
                reject("Unknown history endpoint configuration",
                       {{"endpoint", endpoint}});
            const auto& rules = required(*it, "rules", endpoint);
            expect_object(rules, "rules");
            for (auto role = rules.begin(); role != rules.end(); ++role)
            {
                if (role.key().empty() || !role.value().is_array())
                    reject("Each history role requires an action array",
                           {{"role", role.key()}, {"endpoint", endpoint}});
                for (std::size_t i = 0; i < role.value().size(); ++i)
                    validate_action(role.value()[i],
                                    role.key() + "[" + std::to_string(i) + "]");
            }
            return rules;
        }

        // nullptr is MISSING, distinct from an explicitly present JSON null.
        const json* selected(const json& value, const json& path)
        {
            const json* current = &value;
            for (const auto& step : path)
            {
                if (step.is_string())
                {
                    if (!current->is_object()) return nullptr;
                    const auto it = current->find(step.get_ref<const std::string&>());
                    if (it == current->end()) return nullptr;
                    current = &*it;
                }
                else
                {
                    if (!current->is_array()) return nullptr;
                    const auto index = step.get<std::size_t>();
                    if (index >= current->size()) return nullptr;
                    current = &(*current)[index];
                }
            }
            return current;
        }

        // Optional expression => omit the FIELD, never substitute JSON null.
        std::optional<json> expression(const json& expr, const json& input,
                                       const std::string& location)
        {
            const auto& op = expr.begin().key();
            const auto& value = expr.begin().value();
            if (op == "const") return value;
            if (op == "path" || op == "optional_path")
            {
                const json* found = selected(input, value);
                if (!found && op == "path")
                    reject("Required history path is missing",
                           {{"location", location}, {"path", value}});
                if (!found) return std::nullopt;
                return *found;
            }
            if (op == "map_if_array")
            {
                auto source = expression(value.at("source"), input, location + ".source");
                if (!source || !source->is_array()) return source;
                json mapped = json::array();
                for (std::size_t i = 0; i < source->size(); ++i)
                {
                    const auto& item = (*source)[i];
                    const std::string item_location = location + "[" + std::to_string(i) + "]";
                    const json* rule = nullptr;
                    for (const auto& mapping : value.at("cases"))
                    {
                        const auto& predicate = mapping.at("when");
                        const json* found = selected(item, predicate.at("path"));
                        if (found && *found == predicate.at("equals"))
                        {
                            rule = &mapping.at("emit");
                            break;
                        }
                    }
                    if (!rule && value.contains("otherwise"))
                        rule = &value.at("otherwise");
                    if (!rule)
                        reject("History array item has no matching mapping case",
                               {{"location", item_location}, {"item", item}});
                    auto result = expression(*rule, item, item_location);
                    if (!result)
                        reject("History array mapping cannot omit an item",
                               {{"location", item_location}});
                    mapped.push_back(std::move(*result));
                }
                return mapped;
            }
            json output = json::object();
            for (auto it = value.begin(); it != value.end(); ++it)
            {
                auto child = expression(it.value(), input, location + "." + it.key());
                if (child) output[it.key()] = std::move(*child);
            }
            return output;
        }

        json emit(const json& action, const json& input,
                  const std::string& location)
        {
            auto result = expression(action.at("emit"), input, location);
            if (!result)
                reject("History action cannot omit its top-level emission",
                       {{"location", location}});
            return std::move(*result);
        }

        void execute(const json& action, const json& row,
                     const std::string& location, json& output)
        {
            if (action.contains("when_absent")
                && selected(row, action.at("when_absent"))) return;
            if (action.contains("each"))
            {
                const json* items = selected(row, action.at("each"));
                if (!items) return;
                if (!items->is_array())
                    reject("History each selector must resolve to an array",
                           {{"location", location}, {"path", action.at("each")}});
                for (std::size_t j = 0; j < items->size(); ++j)
                    output.push_back(emit(action, (*items)[j],
                        location + ".each[" + std::to_string(j) + "]"));
            }
            else if ((!action.contains("when_present")
                      || selected(row, action.at("when_present")))
                     && (!action.contains("when_absent")
                         || !selected(row, action.at("when_absent"))))
                output.push_back(emit(action, row, location));
        }
    }

    namespace detail
    {
        const json& rules_for_endpoint(const json& configuration, std::string_view endpoint)
        {
            return rules_for_endpoint_impl(configuration, endpoint);
        }
        void execute_action(const json& action, const json& row,
                            const std::string& location, json& output)
        {
            execute(action, row, location, output);
        }
    }
}
