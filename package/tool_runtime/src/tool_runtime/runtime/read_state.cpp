#include "read_state.h"
#include "../error/error.shared_leaf.h"
#include <map>
#include <mutex>
#include <set>

namespace tool_runtime::detail
{
namespace {
        std::mutex read_state_mutex;
        std::map<std::string, std::set<std::string>> read_files_by_workspace;

}
        std::vector<std::string> read_files(const std::string& workspace_key)
        {
            std::lock_guard lock(read_state_mutex);
            const auto found = read_files_by_workspace.find(workspace_key);
            if (found == read_files_by_workspace.end())
                return {};
            return {found->second.begin(), found->second.end()};
        }

        std::optional<Error> merge_read_files(const std::string& workspace_key, const nlohmann::json& files)
        {
            if (!files.is_array())
                return make_error("merge_read_files", "protocol_error", "Worker readFiles must be an array",
                    {{"path", "readFiles"}, {"value", files}});
            for (std::size_t index = 0; index < files.size(); ++index)
            {
                if (!files[index].is_string())
                    return make_error("merge_read_files", "protocol_error", "Worker readFiles item must be a string",
                        {{"path", "readFiles[" + std::to_string(index) + "]"}, {"value", files[index]}});
            }
            std::lock_guard lock(read_state_mutex);
            std::set<std::string>& target = read_files_by_workspace[workspace_key];
            for (const auto& file : files)
                target.insert(file.get<std::string>());
            return std::nullopt;
        }

}
