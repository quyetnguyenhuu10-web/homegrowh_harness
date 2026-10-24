#pragma once
#include <filesystem>
#include <string>
#include <vector>
#include <account_sandbox>
namespace sessions_v2::detail
{
    // Session owns its policy: configured roots stay immutable; explicit
    // write grants are added only through the native Session API.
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
        // When the worker uses the multi-call binary, select that same trusted
        // image for --native-terminal without changing any PSEC policy.
        std::filesystem::path terminal_launcher_executable;
        std::vector<std::filesystem::path> read_execute_roots;
        std::vector<std::filesystem::path> write_paths;
        bool workspace_read_only = false;
        std::vector<account_sandbox::network_access> allowed_network_access;
        // Resolved from the Host's locked repo.json lease for this Session,
        // never from the list of allowed choices in runtimev2.toml.
        account_sandbox::network_access network = account_sandbox::network_access::none;
        bool host_loopback = false;
    };
    RuntimeRequirements load_runtime_requirements(const std::filesystem::path& runtime_path);
}
