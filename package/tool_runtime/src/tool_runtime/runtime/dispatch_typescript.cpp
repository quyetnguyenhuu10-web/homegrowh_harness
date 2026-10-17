#include "dispatch_typescript.h"
#include "../platform/path_text.shared_leaf.h"

namespace tool_runtime::detail
{
        Result<process_plan> dispatch_typescript(
            const std::string& name, const nlohmann::json& normalized,
            const std::filesystem::path& workspace,
            const runtime_requirements& requirements, const std::vector<std::string>& files)
        {
            const std::string workspace_key = path_text(workspace);
            nlohmann::json request = {
                {"version", 1}, {"tool", name}, {"toolCall", normalized},
                {"context", {{"repositoryPath", workspace_key}}},
                {"readFiles", files}
            };
            process_plan plan;
            plan.executable = requirements.node_executable;
            plan.arguments = {"--preserve-symlinks", "--preserve-symlinks-main", path_text(requirements.tool_host)};
            plan.working_directory = workspace;
            plan.stdin_data = request.dump();
            return Result<process_plan>::success(std::move(plan));
        }

}
