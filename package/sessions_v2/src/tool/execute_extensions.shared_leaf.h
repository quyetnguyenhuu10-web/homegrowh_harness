#pragma once

// @shared-leaf-reason: Both Execute batch validation and streamed tool admission
// must agree on exactly which trusted external controls are present before invocation.
// Legacy Execute helper names also classify conversation tools; no workflow lives here.
// Pure JSON classification has no worker, Session, transport, or catalog state.
// @shared-leaf-alternatives: Keeping the predicates in the Execute operation
// makes the independent streamed admission owner import an unrelated leaf;
// duplicating them can diverge between policy admission and execution.

#include <nlohmann/json.hpp>
#include <string>
#include <vector>

namespace sessions_v2::detail
{
bool trusted_external_tool(const std::string& name);
// External-control batch membership and legacy staged-result requirement
// are distinct: conversation tools may use the trusted remote executor.
bool requires_staged_external_result(const std::string& name);
bool execute_mixes_extensions(const nlohmann::json& call);
std::vector<std::string> execute_extension_names(const nlohmann::json& call);
} // namespace sessions_v2::detail
