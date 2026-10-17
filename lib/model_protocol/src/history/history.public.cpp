#include <model_protocol>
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
        using detail::RuleFailure;

        [[noreturn]] void reject(std::string_view message, json data)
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

    Result<json> convert_impl(const json& configuration,
                         std::string_view endpoint, const json& history)
    {
        try
        {
            const auto& rules = detail::rules_for_endpoint(configuration, endpoint);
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
                    detail::execute_action((*role_it)[j], row,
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

    }

    Result<json> convert(const json& configuration, std::string_view endpoint,
                         const json& history)
    {
        return convert_impl(configuration, endpoint, history);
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
            return convert_impl(json::parse(document), endpoint, history);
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
