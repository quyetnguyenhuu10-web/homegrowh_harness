#include <model_protocol>
#include "usage_calculation.h"

#include <fstream>
#include <iterator>
#include <string>
#include <system_error>
#include <utility>

namespace model_protocol::context_usage
{
    namespace
    {
        using json = nlohmann::json;
        Error error(std::string_view operation, std::string_view type,
                    std::string_view message, json data = json::object())
        {
            return {
                "model_protocol", std::string(operation), std::string(type),
                std::string(message), json::array({std::move(data)}).get<json::array_t>(), {}
            };
        }

        template <typename T>
        Result<T> failure(std::string_view operation, std::string_view message, json data = json::object())
        {
            return Result<T>::failure(error(operation, "validation_error", message, std::move(data)));
        }

    Result<json> evaluate_impl(const json& configuration, std::string_view endpoint,
                          const json& response)
    {
        try
        {
            const auto name = std::string(endpoint);
            if (!configuration.is_object() || !configuration.contains(name)
                || !configuration.at(name).is_object())
                return failure<json>("evaluate_usage", "Unknown endpoint configuration",
                    {{"endpoint", name}});
            const auto& config = configuration.at(name);
            if (!config.contains("usage_path") || !config.contains("fields")
                || !config.at("fields").is_object() || !config.contains("calculations")
                || !config.at("calculations").is_object()
                || !config.at("calculations").contains("context"))
                return failure<json>("evaluate_usage", "Invalid usage configuration",
                    {{"endpoint", name}});

            auto usage = detail::select_usage_path(response, config.at("usage_path"));
            if (usage.error) return usage;
            if (!usage.value->is_object())
                return failure<json>("evaluate_usage", "Usage object is missing",
                    {{"endpoint", name}, {"usage_path", config.at("usage_path")}});

            json values = json::object();
            json output = json::object();
            for (auto field_it = config.at("fields").begin();
                 field_it != config.at("fields").end(); ++field_it)
            {
                auto resolved = detail::resolve_usage_field(*usage.value, field_it.value(), field_it.key());
                if (resolved.error) return Result<json>::failure(std::move(*resolved.error));
                if (*resolved.value)
                {
                    values[field_it.key()] = **resolved.value;
                    output[field_it.key()] = **resolved.value;
                }
                else
                    values[field_it.key()] = nullptr;
            }
            for (auto formula_it = config.at("calculations").begin();
                 formula_it != config.at("calculations").end(); ++formula_it)
            {
                if (values.contains(formula_it.key()))
                    return failure<json>("evaluate_usage", "Calculated key conflicts with usage field",
                        {{"key", formula_it.key()}});
                auto result = detail::expression(formula_it.value(), values, 0);
                if (result.error)
                    return Result<json>::failure(std::move(*result.error));
                if (*result.value)
                    output[formula_it.key()] = **result.value;
                else if (formula_it.key() == "context")
                    return failure<json>("evaluate_usage", "Required context calculation is incomplete",
                        {{"endpoint", name}});
            }
            return Result<json>::success(std::move(output));
        }
        catch (const std::exception& ex)
        {
            return failure<json>("evaluate_usage", "Usage calculation failed",
                {{"exception", ex.what()}});
        }
        catch (...)
        {
            return failure<json>("evaluate_usage", "Unknown usage calculation failure");
        }
    }

    }

    Result<json> evaluate(const json& configuration, std::string_view endpoint,
                          const json& response)
    {
        return evaluate_impl(configuration, endpoint, response);
    }

    Result<json> evaluate_file(const std::filesystem::path& configuration_path,
                               std::string_view endpoint, const json& response)
    {
        try
        {
            std::ifstream input(configuration_path, std::ios::binary);
            if (!input)
                return Result<json>::failure(error("load_usage_config", "io_error",
                    "Cannot open usage configuration", {{"path", configuration_path.string()}}));
            const std::string document((std::istreambuf_iterator<char>(input)),
                                        std::istreambuf_iterator<char>());
            if (input.bad())
                return Result<json>::failure(error("load_usage_config", "io_error",
                    "Reading usage configuration failed", {{"path", configuration_path.string()}}));
            return evaluate_impl(json::parse(document), endpoint, response);
        }
        catch (const std::exception& ex)
        {
            return Result<json>::failure(error("load_usage_config", "validation_error",
                "Invalid usage configuration document",
                {{"path", configuration_path.string()}, {"exception", ex.what()}}));
        }
        catch (...)
        {
            return Result<json>::failure(error("load_usage_config", "validation_error",
                "Unknown usage configuration loading failure"));
        }
    }
}
