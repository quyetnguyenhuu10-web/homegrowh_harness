#include "dispatch_native.h"
#include "../error/error.shared_leaf.h"

namespace tool_runtime::detail
{
        Result<process_plan> dispatch_native(
            const std::string& id, const std::string& name, const nlohmann::json& arguments,
            const std::filesystem::path& workspace,
            const executable_command& executable)
        {
            nlohmann::json requests = nlohmann::json::array();
            if (arguments.is_array())
            {
                for (std::size_t index = 0; index < arguments.size(); ++index)
                {
                    if (!arguments[index].is_object())
                        return Result<process_plan>::failure(make_error(
                            "dispatch_tool", "validation_error", "Tool arguments array must contain only objects",
                            {{"path", "function.arguments[" + std::to_string(index) + "]"}, {"value", arguments[index]}}));
                    requests.push_back(arguments[index]);
                }
            }
            else
                requests.push_back(arguments);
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
