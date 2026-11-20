#include "runtime.h"

#include "wire_json.h"

#include <stdexcept>
#include <utility>

namespace sessions_v2_runtime
{
nlohmann::json Runtime::declare_request()
{
    require_session();
    require_no_pending_stage();

    request_stage_.emplace(sessions_v2::declare_request(*session_));

    const sessions_v2::RequestStage& stage = *request_stage_;
    return nlohmann::json{{"compact", stage.compact()},
                          {"context_usage", stage.context_usage()},
                          {"context_limit", stage.context_limit()},
                          {"model", stage.model()},
                          {"provider", provider_name(stage.selected_provider())}};
}

nlohmann::json Runtime::start_request()
{
    require_session();
    if (!request_stage_)
        throw std::logic_error("no declared request stage");
    auto stage = std::move(*request_stage_);
    request_stage_.reset();
    return {{"turn_id", sessions_v2::start_request(*session_, std::move(stage))}};
}

nlohmann::json Runtime::retry_request(const nlohmann::json& payload)
{
    require_session();
    require_no_pending_stage();
    return {
        {"turn_id", sessions_v2::retry_request(*session_, payload.at("failed_turn_id").get<std::uint64_t>(),
                                               payload.at("origin_turn_id").get<std::uint64_t>(),
                                               payload.at("attempt").get<std::uint32_t>(),
                                               payload.at("maximum").get<std::uint32_t>())}};
}

nlohmann::json Runtime::request_status()
{
    require_session();
    const auto status = sessions_v2::request_status(*session_);
    return {{"turn_id", status.turn_id},
            {"model_finished", status.model_finished},
            {"tools_seen", status.tools_seen},
            {"tools_completed", status.tools_completed},
            {"next_tool", status.next_tool ? *status.next_tool : nlohmann::json(nullptr)},
            {"ready_tools", status.ready_tools},
            {"context_usage", status.context_usage},
            {"context_limit", status.context_limit},
            {"checkpoint_exact", status.checkpoint_exact}};
}

nlohmann::json Runtime::approve_tool(const nlohmann::json& payload)
{
    require_session();
    sessions_v2::approve_tool(*session_, payload.at("turn_id").get<std::uint64_t>(),
                              payload.at("tool_index").get<std::uint64_t>());
    return request_status();
}
nlohmann::json Runtime::approve_tools(const nlohmann::json& payload)
{
    require_session();
    std::vector<std::uint64_t> indices;
    for (const auto& index : payload.at("tool_indices"))
        indices.push_back(index.get<std::uint64_t>());
    sessions_v2::approve_tools(*session_, payload.at("turn_id").get<std::uint64_t>(), indices);
    return request_status();
}

nlohmann::json Runtime::external_tool_result(const nlohmann::json& payload)
{
    require_session();
    sessions_v2::submit_external_tool_result(
        *session_, payload.at("turn_id").get<std::uint64_t>(), payload.at("tool_index").get<std::uint64_t>(),
        payload.at("tool_call_id").get<std::string>(), payload.at("tool_name").get<std::string>(),
        payload.at("result"));
    return {{"status", "accepted"},
            {"turn_id", payload.at("turn_id")},
            {"tool_index", payload.at("tool_index")},
            {"tool_call_id", payload.at("tool_call_id")}};
}

nlohmann::json Runtime::grant_sandbox_write(const nlohmann::json& payload)
{
    require_session();
    sessions_v2::grant_sandbox_write(*session_,
                                     std::filesystem::u8path(payload.at("path").get<std::string>()));
    return {{"access", "read_write"}, {"applies_to", "next_process_launch"}, {"path", payload.at("path")}};
}

nlohmann::json Runtime::grant_terminal_unsandboxed(const nlohmann::json& payload)
{
    require_session();
    const auto turn_id = payload.at("turn_id").get<std::uint64_t>();
    const auto tool_index = payload.at("tool_index").get<std::uint64_t>();
    std::vector<std::uint64_t> children;
    for (const auto& index : payload.at("child_indices"))
        children.push_back(index.get<std::uint64_t>());
    sessions_v2::grant_terminal_unsandboxed(*session_, turn_id, tool_index, children);
    return {{"status", "granted"},
            {"turn_id", turn_id},
            {"tool_index", tool_index},
            {"child_indices", children},
            {"applies_to", "one_tool_call"}};
}

nlohmann::json Runtime::complete_request(const nlohmann::json& payload)
{
    require_session();
    sessions_v2::complete_request(*session_, payload.at("turn_id").get<std::uint64_t>());
    return nlohmann::json::object();
}
} // namespace sessions_v2_runtime
