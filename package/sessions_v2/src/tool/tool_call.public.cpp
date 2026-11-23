#include "tool_call.h"
#include "remote_tool_executor.h"
#include <session/runtime_requirements.shared_leaf.h>
#include "tool_call.publish.support_public.h"
#include <utility>

namespace sessions_v2::detail
{
ToolCallHandler::ToolCallHandler(EventPortCapabilities port, const RuntimeRequirements& runtime,
                                 const nlohmann::json& tool_definitions,
                                 std::uint32_t tool_result_timeout_ms, std::stop_token close_token,
                                 const std::string& terminal_owner_id,
                                 const std::filesystem::path& conversation_db_path,
                                 const std::string& conversation_id,
                                 const std::string& terminal_delta_endpoint,
                                 const std::string& terminal_delta_address, bool publish_results, bool isolated)
    : port_(port), publish_results_(publish_results)
{
    remote_executor_ = std::make_unique<RemoteToolExecutor>(port, runtime, close_token,
        isolated ? "isolated" : publish_results ? "ordinary" : "batch");
}
ToolCallHandler::~ToolCallHandler() = default;

HandledToolCall ToolCallHandler::finish(HandledToolCall&& handled, const nlohmann::json& origin)
{
    if (!publish_results_)
        return std::move(handled);
    const auto id = handled.tool_call.value("id", std::string());
    publish_tool_events(port_, handled, origin, id);
    emitted_results_.insert(id);
    return std::move(handled);
}
HandledToolCall ToolCallHandler::publish(HandledToolCall&& handled) { return finish(std::move(handled)); }
bool ToolCallHandler::has_result(const std::string& call_id) const
{
    return emitted_results_.contains(call_id);
}
HandledToolCall ToolCallHandler::group_result(const nlohmann::json& call, const nlohmann::json& status,
                                              const std::optional<Error>& error, const nlohmann::json& origin)
{
    const auto& id = call.at("id").get_ref<const std::string&>();
    nlohmann::json content = error ? nlohmann::json{{"status", "error"}, {"error", *error}} : status;
    return finish(
        {nlohmann::json(call), {{"role", "tool"}, {"tool_call_id", id}, {"content", content.dump()}}},
        origin);
}
HandledToolCall ToolCallHandler::unfinished(const nlohmann::json& call, const nlohmann::json& origin)
{
    if (!call.is_object() || !call.contains("id") || !call.at("id").is_string() ||
        call.at("id").get_ref<const std::string&>().empty())
        throw ErrorException(Error{"sessions_v2",
                                   "unfinished_tool_result",
                                   "validation_error",
                                   "A real tool call ID is required for a missing result",
                                   {},
                                   {}});
    const auto& id = call.at("id").get_ref<const std::string&>();
    if (has_result(id))
        throw ErrorException(Error{"sessions_v2",
                                   "unfinished_tool_result",
                                   "state_error",
                                   "Tool call already has a result",
                                   {{{"call_id", id}}},
                                   {}});
    Error cancellation{"tool_runtime",    "unfinished_tool_result", "cancelled",
                       "Chưa có kết quả", {{{"call_id", id}}},      {}};
    return finish(timeout_tool_result(call, cancellation), origin);
}
HandledToolCall ToolCallHandler::execute(const nlohmann::json& call,
                                       std::uint64_t turn_id, std::uint64_t tool_index)
{
    return finish(remote_executor_->execute(call, turn_id, tool_index));
}

void ToolCallHandler::finish_worker()
{
    remote_executor_->finish_worker();
}

void ToolCallHandler::cancel_worker() noexcept {}
} // namespace sessions_v2::detail
