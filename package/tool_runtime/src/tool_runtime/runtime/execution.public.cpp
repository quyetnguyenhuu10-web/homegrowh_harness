#include "runtime.h"
#include "prepare_call.h"
#include "normalize_result.h"
#include "terminal.h"
#include "tool_rule.h"
#include "../error/error.shared_leaf.h"
#include "../platform/current_workspace.h"
#include "../process/process.h"
#include <utility>

namespace tool_runtime::detail {
namespace {
        nlohmann::json error_item(Error&& error)
        {
            return {{"ok", false}, {"value", nullptr}, {"error", std::move(error)}};
        }

        nlohmann::json value_item(nlohmann::json&& value)
        {
            return {{"ok", true}, {"value", std::move(value)}, {"error", nullptr}};
        }

        nlohmann::json result_item_from_message(const nlohmann::json& message)
        {
            auto normalized = normalize_result_message(message, "tool_worker", "invoke");
            if (normalized.error) return error_item(std::move(*normalized.error));
            auto item = value_item(std::move(*normalized.value));
            if (message.at("content").is_array())
                item["content_parts"] = message.at("content");
            return item;
        }

        execution_result make_execution_result(prepared_call&& prepared, nlohmann::json&& item)
        {
            const std::string& call_id = prepared.canonical.at("id").get_ref<const std::string&>();
            nlohmann::json content_parts = nullptr;
            if (item.contains("content_parts"))
            {
                content_parts = std::move(item["content_parts"]);
                item.erase("content_parts");
            }
            nlohmann::json results = nlohmann::json::array();
            results.push_back(std::move(item));
            const nlohmann::json envelope = {
                {"version", 1}, {"tool", prepared.definition ? *prepared.definition : nlohmann::json(nullptr)},
                {"call_id", call_id}, {"results", std::move(results)}
            };
            nlohmann::json result = {
                {"role", "tool"}, {"tool_call_id", call_id},
                {"content", content_parts.is_array() ? std::move(content_parts) : nlohmann::json(envelope.dump())}
            };
            return {std::move(prepared.canonical), std::move(result)};
        }
}
    execution_result execute_error(const nlohmann::json& input, Error&& error)
    {
        prepared_call prepared;
        prepared.canonical = canonical_fallback(input);
        return make_execution_result(std::move(prepared), error_item(std::move(error)));
    }

    execution_result execute_tool(
        const nlohmann::json& input,
        const std::filesystem::path& settings_path,
        const nlohmann::json& tool_definitions)
    {
        prepared_call prepared;
        try
        {
            auto requirements = load_runtime_requirements(settings_path);
            if (requirements.error)
            {
                prepared.canonical = canonical_fallback(input);
                return make_execution_result(
                    std::move(prepared),
                    error_item(std::move(*requirements.error)));
            }
            prepared = prepare_call(input, tool_definitions);
            if (prepared.error)
                return make_execution_result(std::move(prepared), error_item(std::move(*prepared.error)));
            const auto& native_name = prepared.canonical.at("function").at("name");
            if (is_terminal_tool(native_name.get_ref<const std::string&>()))
            {
                auto workspace = current_workspace();
                if (workspace.error)
                    return make_execution_result(std::move(prepared), error_item(std::move(*workspace.error)));
                const auto& encoded = prepared.canonical.at("function").at("arguments").get_ref<const std::string&>();
                auto parsed = parse_json(encoded, "parse_native_arguments");
                if (parsed.error)
                    return make_execution_result(std::move(prepared), error_item(std::move(*parsed.error)));
                auto arguments = terminal_arguments(native_name.get_ref<const std::string&>(), *parsed.value);
                if (arguments.error)
                    return make_execution_result(std::move(prepared), error_item(std::move(*arguments.error)));
                auto result = prepare_terminal_open(*arguments.value, *workspace.value);
                return result.error
                    ? make_execution_result(std::move(prepared), error_item(std::move(*result.error)))
                    : make_execution_result(std::move(prepared), value_item(std::move(*result.value)));
            }
            auto plan = dispatch_tool(prepared.canonical, *requirements.value);
            if (plan.error)
                return make_execution_result(std::move(prepared), error_item(std::move(*plan.error)));
            process::result child = process::run(
                plan.value->executable, plan.value->arguments, plan.value->working_directory, plan.value->stdin_data);
            process_result_view view;
            view.started = child.started;
            view.exit_code = child.exit_code;
            view.error = std::move(child.error);
            view.stdout_text = std::move(child.stdout_text);
            view.stderr_text = std::move(child.stderr_text);
            auto normalized = normalize_tool(prepared.canonical, view);
            if (normalized.error)
                return make_execution_result(std::move(prepared), error_item(std::move(*normalized.error)));
            return make_execution_result(std::move(prepared), result_item_from_message(normalized.value->json));
        }
        catch (...)
        {
            if (prepared.canonical.is_null())
                prepared.canonical = canonical_fallback(input);
            return make_execution_result(std::move(prepared), error_item(current_exception_error("execute_tool")));
        }
    }
}
