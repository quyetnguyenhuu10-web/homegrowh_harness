#include <model_protocol>
#include "tool_rules.h"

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
        using detail::RuleFailure;

        Error make_error(std::string_view operation, std::string_view type,
                         std::string_view message, json&& facts = json::object())
        {
            json::array_t data;
            data.push_back(std::move(facts));
            return {"model_protocol", std::string(operation), std::string(type),
                    std::string(message), std::move(data), {}};
        }

    Result<void> validate_impl(const json& configuration)
    {
        try
        {
            detail::validate_rules(configuration);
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

    }

    Result<void> validate(const json& configuration)
    {
        return validate_impl(configuration);
    }

    Result<std::string> project(const json& configuration, std::string_view content)
    {
        auto checked = validate_impl(configuration);
        if (!checked) return Result<std::string>::failure(std::move(*checked.error));
        try
        {
            return detail::project_validated(configuration, content);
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
