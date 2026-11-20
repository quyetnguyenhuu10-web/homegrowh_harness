#pragma once
#include "run_state.shared_leaf.h"

namespace mcp_runtime::detail
{
// RPC consumes the caller-owned Server directly; it has no connection-support dependency.
Result rpc(Server& server, const Json& request);
} // namespace mcp_runtime::detail
