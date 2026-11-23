#pragma once
#include <account_sandbox>
#include <native/runtime_requirements.shared_leaf.h>
namespace tool_dispatcher::native
{
// Only the owning Public tool or terminal dispatcher selects the native
// policy configurator. This leaf assembles request data but cannot apply PSEC.
using ConfigureFilesystemPermissions = account_sandbox::Result<void> (*)(
    account_sandbox::native_request&, const std::vector<account_sandbox::filesystem_permission>&);
account_sandbox::native_request
process_request(const std::filesystem::path& workspace, const RuntimeRequirements& runtime,
                const std::filesystem::path& executable, const std::filesystem::path& cwd,
                const std::vector<std::string>& arguments, std::string&& initial_input,
                ConfigureFilesystemPermissions configure_permissions);
}
