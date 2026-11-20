#include <session_v2>
#include "session_internal.h"
#include <tool/tool_call.h>
#include "streaming_turn.h"
#include <context/tool_result_projection.h>
#include <tool/mcp_catalog.h>
#include <model_protocol>
#include <stdexcept>
#include <unordered_set>
#include <utility>

namespace sessions_v2
{
std::uint64_t finalize_cancelled_tool_results(Session& session)
{
    if (!session.data_)
        throw std::logic_error("session is already closed");
    auto& data = *session.data_;
    if (!data.close_token.stop_requested())
        throw ErrorException(Error{"sessions_v2",
                                   "finalize_cancelled_tool_results",
                                   "state_error",
                                   "Session cancellation has not been requested",
                                   {},
                                   {}});
    if (data.pending_tool_capture_failure)
        std::rethrow_exception(data.pending_tool_capture_failure);

    // The runtime invokes this from its serialized executor, after the
    // active approve_tool command has yielded to cancellation. Join the
    // provider before inspecting its last streamed tool snapshots.
    data.tool_handler.cancel_worker();
    if (data.streaming_turn)
    {
        data.streaming_turn->cancel();
        for (auto& call : data.streaming_turn->unresolved_calls())
            data.pending_tools_on_cancel.push_back(std::move(call));
    }

    std::uint64_t added = 0;
    std::unordered_set<std::string> visited;
    for (const auto& call : data.pending_tools_on_cancel)
    {
        const auto& id = call.at("id").get_ref<const std::string&>();
        if (!visited.insert(id).second || data.tool_handler.has_result(id))
            continue;
        // Tool owns result construction and standard event emission.
        const auto name = call.at("function").at("name").get<std::string>();
        auto handled = data.tool_handler.unfinished(call, detail::mcp_event_origin(data.mcp_tools, name));
        detail::project_tool_result_for_model(handled.result_message,
                                              data.request_protocol.at("tool_result_rules"),
                                              &model_protocol::tool_results::project);
        ++added;
    }
    data.pending_tools_on_cancel.clear();
    return added;
}
} // namespace sessions_v2
