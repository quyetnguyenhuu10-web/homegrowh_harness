#include "process_request.h"
#include "wide.shared_leaf.h"
#include <native/error.shared_leaf.h>
#include <limits>
namespace tool_dispatcher::native
{
account_sandbox::native_request
process_request(const std::filesystem::path& workspace, const RuntimeRequirements& runtime,
                const std::filesystem::path& executable, const std::filesystem::path& cwd,
                const std::vector<std::string>& arguments, std::string&& initial_input,
                ConfigureFilesystemPermissions configure_permissions)
{
    account_sandbox::native_request request;
    request.workspace = workspace;
    request.working_directory = cwd;
    request.executable = executable;
    request.terminal_launcher = runtime.terminal_launcher_executable;
    request.read_only_paths = runtime.read_execute_roots;
    request.write_paths = runtime.write_paths;
    request.deny_write_paths.push_back(runtime.runtime_path);
    std::vector<account_sandbox::filesystem_permission> permissions;
    permissions.reserve(runtime.filesystem_permissions.size() + 1);
    permissions.push_back({workspace, runtime.workspace_read_only
                                          ? account_sandbox::filesystem_access::read_only
                                          : account_sandbox::filesystem_access::read_write});
    permissions.insert(permissions.end(), runtime.filesystem_permissions.begin(),
                       runtime.filesystem_permissions.end());
    auto configured = configure_permissions(request, permissions);
    if (configured.error)
        throw ErrorException(convert_error<Error>(std::move(*configured.error)));
    request.network = runtime.network;
    request.host_loopback = runtime.host_loopback;

    for (const auto& argument : arguments)
        request.arguments.push_back(wide(argument));
    request.stdin_data = std::move(initial_input);
    request.timeout_ms = (std::numeric_limits<std::uint32_t>::max)();
    return request;
}
} // namespace tool_dispatcher::native
