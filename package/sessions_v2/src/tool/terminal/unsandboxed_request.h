#pragma once
#include <nlohmann/json.hpp>
#include <cstdint>
#include <set>

namespace sessions_v2::detail
{
struct TerminalUnsandboxedRequest
{
    bool requested = false;
    bool direct = false;
    std::set<std::uint64_t> child_indices;
};

// Parse only the provider's canonical tool call. No plan, worker result,
// or model-supplied approval flag is a trusted source of permissions.
TerminalUnsandboxedRequest terminal_unsandboxed_request(const nlohmann::json& call);
} // namespace sessions_v2::detail
