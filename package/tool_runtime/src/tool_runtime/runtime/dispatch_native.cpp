#include "dispatch_native.h"
#include "../error/error.shared_leaf.h"

namespace tool_runtime::detail
{
        Result<process_plan> dispatch_native(
            const std::string& id, const std::string& name, const nlohmann::json& arguments,
            const std::filesystem::path& workspace,
            const executable_command& executable)
        {
            const nlohmann::json* items = &arguments;
            if (name == "edit_file")
            {
                if (!arguments.is_object() || arguments.size() != 1
                    || !arguments.contains("edits") || !arguments.at("edits").is_array())
                    return Result<process_plan>::failure(make_error(
                        "dispatch_tool", "validation_error", "edit_file requires an edits array",
                        {{"path", "function.arguments.edits"}}));
                items = &arguments.at("edits");
            }
            nlohmann::json requests = nlohmann::json::array();
            if (items->is_array())
            {
                for (std::size_t index = 0; index < items->size(); ++index)
                {
                    if (!(*items)[index].is_object())
                        return Result<process_plan>::failure(make_error(
                            "dispatch_tool", "validation_error", "Tool arguments array must contain only objects",
                            {{"path", name == "edit_file" ? "function.arguments.edits[" + std::to_string(index) + "]"
                                : "function.arguments[" + std::to_string(index) + "]"}, {"value", (*items)[index]}}));
                    requests.push_back((*items)[index]);
                }
            }
            else
                requests.push_back(*items);
            if (requests.empty())
                return Result<process_plan>::failure(make_error(
                    "dispatch_tool", "validation_error", "Tool arguments must not be empty", {{"tool", name}}));
            nlohmann::json envelope = {
                {"version", 1}, {"tool", name}, {"call_id", id},
                {"arguments", {{"requests", std::move(requests)}}}
            };
            process_plan plan;
            plan.executable = executable.path;
            for (const auto& argument : executable.arguments)
            {
                if (argument != "--toolcall-stdin")
                    plan.arguments.push_back(argument);
            }
            plan.arguments.push_back("--toolcall-stdin");
            plan.working_directory = workspace;
            plan.stdin_data = envelope.dump();
            return Result<process_plan>::success(std::move(plan));
        }

}
