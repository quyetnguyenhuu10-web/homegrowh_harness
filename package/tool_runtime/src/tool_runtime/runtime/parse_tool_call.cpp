#include "parse_tool_call.h"
#include "../error/error.shared_leaf.h"

namespace tool_runtime::detail
{
        Result<ToolCall> parse_tool_call(const nlohmann::json& source)
        {
            const auto invalid = [&source](std::string_view path, std::string_view message)
            {
                return Result<ToolCall>::failure(make_error(
                    "parse_tool_call", "validation_error", message,
                    {{"path", path}, {"tool_call", source}}));
            };
            if (!source.is_object())
                return invalid("tool_call", "Tool call must be an object");
            const auto id = source.find("id");
            if (id == source.end() || !id->is_string() || id->get_ref<const std::string&>().empty())
                return invalid("tool_call.id", "Tool call id must be a non-empty string");
            const auto type = source.find("type");
            if (type == source.end() || !type->is_string() || *type != "function")
                return invalid("tool_call.type", "Tool call type must be function");
            const auto function = source.find("function");
            if (function == source.end() || !function->is_object())
                return invalid("tool_call.function", "Tool call function must be an object");
            const auto name = function->find("name");
            if (name == function->end() || !name->is_string() || name->get_ref<const std::string&>().empty())
                return invalid("tool_call.function.name", "Tool call function name must be a non-empty string");
            const auto arguments = function->find("arguments");
            if (arguments == function->end())
                return invalid("tool_call.function.arguments", "Tool call arguments are required");

            nlohmann::json parsed_arguments;
            if (arguments->is_string())
            {
                auto parsed = parse_json(arguments->get_ref<const std::string&>(), "parse_tool_call",
                    {{"path", "tool_call.function.arguments"}});
                if (parsed.error)
                    return Result<ToolCall>::failure(std::move(*parsed.error));
                parsed_arguments = std::move(*parsed.value);
            }
            else
                parsed_arguments = *arguments;
            if (!parsed_arguments.is_object() && !parsed_arguments.is_array())
                return invalid("tool_call.function.arguments", "Tool arguments must be an object or array");

            nlohmann::json normalized = source;
            normalized["function"]["arguments"] = parsed_arguments;
            return Result<ToolCall>::success(ToolCall{
                id->get<std::string>(), name->get<std::string>(),
                std::move(parsed_arguments), std::move(normalized)});
        }

}
