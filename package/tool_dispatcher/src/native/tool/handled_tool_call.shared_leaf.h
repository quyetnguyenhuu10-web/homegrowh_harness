#pragma once

// @shared-leaf-reason: Native ToolCallHandler, Session's model-stream
// reconciliation and cancellation execution need one identical correlated
// tool-call/result value. This is a pure data pair without invocation policy.
// @shared-leaf-alternatives: Importing ToolCallHandler's implementation header
// into the streaming Request leaf couples otherwise independent lifetimes;
// copying the pair risks different ID/error correlation.
#include <nlohmann/json.hpp>

namespace tool_dispatcher::native
{
struct HandledToolCall
{
    nlohmann::json tool_call;
    nlohmann::json result_message;
};
} // namespace tool_dispatcher::native
