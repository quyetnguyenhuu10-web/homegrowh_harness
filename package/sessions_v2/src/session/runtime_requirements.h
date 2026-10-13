#pragma once
#include <filesystem>
#include <string>
#include <vector>
#include <account_sandbox>
namespace sessions_v2::detail
{
    // A Session owns this immutable policy snapshot. Artifact locators never grant access.
    struct RuntimeRequirements
    {
        std::filesystem::path runtime_path, tool_runtime_executable;
        std::vector<std::filesystem::path> read_execute_roots;
        std::vector<account_sandbox::network_access> allowed_network_access;
        // Resolved from the Host's locked repo.json lease for this Session,
        // never from the list of allowed choices in runtimev2.toml.
        account_sandbox::network_access network = account_sandbox::network_access::none;
    };
    RuntimeRequirements load_runtime_requirements(const std::filesystem::path& runtime_path);
}
