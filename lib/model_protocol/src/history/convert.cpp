#include <model_protocol>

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
        struct RuleFailure
        {
            std::string message;
            json data;
        };

        [[noreturn]] void reject(std::string_view message, json data = json::object())
        {
            throw RuleFailure{std::string(message), std::move(data)};
        }

        Error make_error(std::string_view operation, std::string_view type,
                         std::string_view message, json data = json::object())
        {
            return {"model_protocol", std::string(operation), std::string(type),
                    std::string(message), json::array({std::move(data)}).get<json::array_t>(), {}};
        }

        template <typename T>
        Result<T> failed(std::string_view operation, std::string_view type,
                         std::string_view message, json data = json::object())
        {
            return Result<T>::failure(make_error(
                operation, type, message, std::move(data)));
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
            reject("Unknown history expression operator",
                   {{"location", location}, {"operator", op}});
        }

        void validate_action(const json& action, const std::string& location)
        {
            expect_object(action, location);
            for (auto it = action.begin(); it != action.end(); ++it)
                if (it.key() != "emit" && it.key() != "each"
                    && it.key() != "when_present")
                    reject("Unknown history action option",
                           {{"location", location}, {"option", it.key()}});
            if (action.contains("each") && action.contains("when_present"))
                reject("History action cannot combine each and when_present",
                       {{"location", location}});
            validate_expr(required(action, "emit", location), 0, location + ".emit");
            if (action.contains("each"))
                validate_path(action.at("each"), location + ".each");
            if (action.contains("when_present"))
                validate_path(action.at("when_present"), location + ".when_present");
        }

        const json& rules_for_endpoint(const json& configuration,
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
            else if (!action.contains("when_present")
                     || selected(row, action.at("when_present")))
                output.push_back(emit(action, row, location));
        }
    }

    Result<json> convert(const json& configuration,
                         std::string_view endpoint, const json& history)
    {
        try
        {
            const auto& rules = rules_for_endpoint(configuration, endpoint);
            if (!history.is_array())
                reject("History input must be a JSON array", {{"endpoint", endpoint}});
            json output = json::array();
            for (std::size_t i = 0; i < history.size(); ++i)
            {
                const auto& row = history[i];
                if (!row.is_object() || !row.contains("role")
                    || !row.at("role").is_string())
                    reject("History message requires a string role",
                           {{"message_index", i}});
                const auto& role = row.at("role").get_ref<const std::string&>();
                const auto role_it = rules.find(role);
                if (role_it == rules.end())
                    reject("History role has no conversion rule",
                           {{"message_index", i}, {"role", role}, {"endpoint", endpoint}});
                for (std::size_t j = 0; j < role_it->size(); ++j)
                    execute((*role_it)[j], row,
                        role + "[" + std::to_string(j) + "]@" + std::to_string(i),
                        output);
            }
            return Result<json>::success(std::move(output));
        }
        catch (const RuleFailure& error)
        {
            return failed<json>("convert_history", "validation_error",
                                error.message, error.data);
        }
        catch (const std::exception& error)
        {
            return failed<json>("convert_history", "exception_error",
                                "History conversion failed",
                                {{"exception", error.what()}});
        }
        catch (...)
        {
            return failed<json>("convert_history", "exception_error",
                                "Unknown history conversion failure");
        }
    }

    Result<json> convert_file(const std::filesystem::path& configuration_path,
                              std::string_view endpoint, const json& history)
    {
        try
        {
            std::ifstream file(configuration_path, std::ios::binary);
            if (!file)
                return failed<json>("load_history_config", "io_error",
                                    "Cannot open history configuration",
                                    {{"path", configuration_path.string()}});
            const std::string document((std::istreambuf_iterator<char>(file)),
                                       std::istreambuf_iterator<char>());
            if (file.bad())
                return failed<json>("load_history_config", "io_error",
                                    "Reading history configuration failed",
                                    {{"path", configuration_path.string()}});
            return convert(json::parse(document), endpoint, history);
        }
        catch (const json::parse_error& error)
        {
            return failed<json>("load_history_config", "validation_error",
                                "Invalid history JSON document",
                                {{"path", configuration_path.string()},
                                 {"byte", error.byte}, {"exception", error.what()}});
        }
        catch (const std::exception& error)
        {
            return failed<json>("load_history_config", "exception_error",
                                "Loading history configuration failed",
                                {{"path", configuration_path.string()},
                                 {"exception", error.what()}});
        }
        catch (...)
        {
            return failed<json>("load_history_config", "exception_error",
                                "Unknown history configuration loading failure");
        }
    }
}
