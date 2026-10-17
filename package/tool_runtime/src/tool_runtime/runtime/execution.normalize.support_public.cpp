#include "runtime.h"
#include "parse_tool_call.h"
#include "is_typescript_tool.h"
#include "read_state.h"
#include "normalize_result.h"
#include "../platform/current_workspace.h"
#include "../platform/path_text.shared_leaf.h"
#include "../error/error.shared_leaf.h"

namespace tool_runtime::detail
{
namespace {
        nlohmann::json tool_result(const std::string& call_id, nlohmann::json&& payload)
        {
            return {
                {"role", "tool"},
                {"tool_call_id", call_id},
                {"content", payload.dump()}
            };
        }

        nlohmann::json process_details(const process_result_view& result)
        {
            return {
                {"started", result.started},
                {"exit_code", result.exit_code},
                {"stdout", text_payload(result.stdout_text)},
                {"stderr", text_payload(result.stderr_text)}
            };
        }

        Result<nlohmann::json> normalize_typescript(
            const ToolCall& call, const std::filesystem::path& workspace, const process_result_view& result)
        {
            auto parsed = parse_json(result.stdout_text, "parse_worker_response", process_details(result));
            if (parsed.error)
                return parsed;
            auto& response = *parsed.value;
            if (!response.is_object())
                return Result<nlohmann::json>::failure(make_error(
                    "normalize_worker_response", "protocol_error", "Worker response must be an object",
                    {{"response", response}, {"process", process_details(result)}}));
            const auto ok = response.find("ok");
            if (ok == response.end() || !ok->is_boolean())
                return Result<nlohmann::json>::failure(make_error(
                    "normalize_worker_response", "protocol_error", "Worker response must contain a boolean ok field",
                    {{"response", response}, {"process", process_details(result)}}));
            if (!ok->get<bool>())
            {
                auto failure = normalize_result_payload(std::move(response), call.name, "invoke");
                if (failure.error)
                    return failure;
                return Result<nlohmann::json>::failure(make_error(
                    "normalize_worker_response", "protocol_error", "Worker reported failure without an error"));
            }
            const auto reported = response.find("error");
            if (reported != response.end() && !reported->is_null())
                return normalize_result_payload(std::move(response), call.name, "invoke");
            const auto message = response.find("result");
            const auto files = response.find("readFiles");
            if (message == response.end() || !message->is_object() || files == response.end())
                return Result<nlohmann::json>::failure(make_error(
                    "normalize_worker_response", "protocol_error", "Worker response is incomplete",
                    {{"response", response}, {"process", process_details(result)}}));
            auto content = normalize_result_message(*message, call.name, "invoke");
            auto files_error = merge_read_files(path_text(workspace), *files);
            if (content.error && files_error)
            {
                std::vector<Error> causes;
                causes.push_back(std::move(*content.error));
                causes.push_back(std::move(*files_error));
                return Result<nlohmann::json>::failure(dependency_error(
                    "normalize_worker_response", "Worker result and read state both failed", std::move(causes)));
            }
            if (content.error)
                return content;
            if (files_error)
                return Result<nlohmann::json>::failure(std::move(*files_error));
            return Result<nlohmann::json>::success(nlohmann::json(*message));
        }

        Result<nlohmann::json> normalize_native(const ToolCall& call, const process_result_view& result)
        {
            auto parsed = parse_json(result.stdout_text, "parse_native_response", process_details(result));
            if (parsed.error)
                return parsed;
            auto payload = normalize_result_payload(std::move(*parsed.value), call.name, "invoke");
            if (payload.error)
                return payload;
            // Native image tools may return structured content using the same
            // input_text/input_image parts as the existing TypeScript view_image
            // tool. The normal Tool Runtime projection already preserves these
            // parts as model-visible multimodal content. Do not special-case
            // sandbox, Session or image routing for Computer Use.
            const auto parts = payload.value->find("content_parts");
            if (parts != payload.value->end())
            {
                if (!parts->is_array() || parts->empty())
                    return Result<nlohmann::json>::failure(make_error(
                        "normalize_native", "protocol_error", "Native content_parts must be a nonempty array"));
                for (const auto& part : *parts)
                {
                    if (!part.is_object() || !part.contains("type") || !part.at("type").is_string()
                        || (part.at("type") != "input_text" && part.at("type") != "input_image"))
                        return Result<nlohmann::json>::failure(make_error(
                            "normalize_native", "protocol_error", "Unexpected native content part"));
                    const bool image = part.at("type") == "input_image";
                    const char* key = image ? "image_url" : "text";
                    if (!part.contains(key) || !part.at(key).is_string())
                        return Result<nlohmann::json>::failure(make_error(
                            "normalize_native", "protocol_error", "Native content part is incomplete"));
                }
                return Result<nlohmann::json>::success({{"role", "tool"},
                    {"tool_call_id", call.id}, {"content", *parts}});
            }
            return Result<nlohmann::json>::success(tool_result(call.id, std::move(*payload.value)));
        }
}
    Result<normalized_result> normalize_tool(const nlohmann::json& input, const process_result_view& result)
    {
        try
        {
            auto parsed = parse_tool_call(input);
            if (parsed.error)
                return Result<normalized_result>::failure(std::move(*parsed.error));
            const ToolCall& call = *parsed.value;
            if (result.error && result.stdout_text.empty())
            {
                std::vector<Error> causes{*result.error};
                return Result<normalized_result>::failure(dependency_error(
                    "execute_tool", "Tool process failed", std::move(causes),
                    {{"tool", call.name}, {"process", process_details(result)}}));
            }
            Result<nlohmann::json> normalized;
            if (is_typescript_tool(call.name))
            {
                auto workspace = current_workspace();
                if (workspace.error)
                    return Result<normalized_result>::failure(std::move(*workspace.error));
                normalized = normalize_typescript(call, *workspace.value, result);
            }
            else
                normalized = normalize_native(call, result);
            if (result.error)
            {
                std::vector<Error> causes{*result.error};
                if (normalized.error)
                    causes.push_back(std::move(*normalized.error));
                return Result<normalized_result>::failure(dependency_error(
                    "execute_tool", "Tool process failed", std::move(causes),
                    {{"tool", call.name}, {"process", process_details(result)}}));
            }
            if (!result.started)
            {
                Error error = make_error("execute_tool", "process_error", "Tool process was not started",
                    {{"tool", call.name}, {"process", process_details(result)}});
                if (normalized.error)
                    error.causes.push_back(std::move(*normalized.error));
                return Result<normalized_result>::failure(std::move(error));
            }
            if (normalized.error)
            {
                if (result.exit_code != 0)
                {
                    std::vector<Error> causes;
                    causes.push_back(std::move(*normalized.error));
                    return Result<normalized_result>::failure(dependency_error(
                        "execute_tool", "Tool process exited unsuccessfully", std::move(causes),
                        {{"tool", call.name}, {"process", process_details(result)}}));
                }
                return Result<normalized_result>::failure(std::move(*normalized.error));
            }
            if (result.exit_code != 0)
                return Result<normalized_result>::failure(make_error(
                    "execute_tool", "process_error", "Tool process exited unsuccessfully",
                    {{"tool", call.name}, {"process", process_details(result)}, {"response", *normalized.value}}));
            return Result<normalized_result>::success(normalized_result{std::move(*normalized.value), result.stderr_text});
        }
        catch (...)
        {
            return Result<normalized_result>::failure(current_exception_error("normalize_tool"));
        }
    }
}
