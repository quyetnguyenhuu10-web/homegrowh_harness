#include "tool_call.h"

namespace tool_dispatcher::native
{
// Pure correlated timeout/error result construction belongs to the tool-call
// leaf, not the Public dispatcher. No worker, terminal or provider is invoked.
HandledToolCall timeout_tool_result(const nlohmann::json& call, const Error& error)
{
    const auto& id = call.at("id").get_ref<const std::string&>();
    nlohmann::json payload{
        {"version", 1},
        {"tool", nullptr},
        {"call_id", id},
        {"results", nlohmann::json::array({{{"ok", false}, {"value", nullptr}, {"error", error}}})}};
    return {nlohmann::json(call), {{"role", "tool"}, {"tool_call_id", id}, {"content", payload.dump()}}};
}
} // namespace tool_dispatcher::native
