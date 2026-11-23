#pragma once

// @shared-leaf-reason: ToolDispatcher admission, native process creation, tool
// execution and terminal ownership all require one identical native policy
// snapshot, with account_sandbox enums and filesystem grants. This is only
// plain data; loading/validation and enforcement stay in their native owners.
// @shared-leaf-alternatives: Repeating the policy structure in separate
// session/tool/terminal leaves would silently diverge permissions and network
// boundaries. A Public callback would make the policy mutable across native
// process lifetimes and invalidate the ToolDispatcher's immutable lease.
#include <account_sandbox>
#include <cstdint>
#include <filesystem>
#include <string>
#include <vector>

namespace tool_dispatcher::native
{
// A native pipe waits for real command completion, bounded independently of
// untrusted PTY yield_time_ms. Registry and broker share one ToolDispatcher policy.
inline constexpr std::uint32_t pipe_completion_wait_ms = 420000;
struct NativeExecutable
{
    std::filesystem::path path;
    std::vector<std::string> arguments;
};
struct RuntimeRequirements
{
    std::filesystem::path runtime_path, tool_runtime_executable;
    std::vector<std::string> tool_runtime_arguments;
    NativeExecutable terminal_runtime;
    // Empty means the account_sandbox trusted standalone launcher.
    // If using the multi-call worker, select the same trusted image for
    // --native-terminal; never obtain its identity from a tool argument.
    std::filesystem::path terminal_launcher_executable;
    std::vector<std::filesystem::path> read_execute_roots;
    std::vector<std::filesystem::path> write_paths;
    std::vector<account_sandbox::filesystem_permission> filesystem_permissions;
    bool workspace_read_only = false;
    std::vector<account_sandbox::network_access> allowed_network_access;
    // The Host's locked repo.json lease selects this value.
    account_sandbox::network_access network = account_sandbox::network_access::none;
    bool host_loopback = false;
};
} // namespace tool_dispatcher::native

namespace tool_dispatcher::native {
RuntimeRequirements load_runtime_requirements(const std::filesystem::path& runtime_path);
}
