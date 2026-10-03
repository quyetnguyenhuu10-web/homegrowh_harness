#include "runtime.h"

#include "wire_json.h"

#include <stdexcept>
#include <utility>

namespace sessions_runtime
{
    nlohmann::json Runtime::declare_request()
    {
        auto& entry = active_session();
        require_no_pending_stage();

        entry.stage.emplace(sessions::declare_request(*entry.session));

        const sessions::RequestStage& stage = *entry.stage;
        return nlohmann::json{
            {"compact", stage.compact()},
            {"context_usage", stage.context_usage()},
            {"context_limit", stage.context_limit()},
            {"model", stage.model()},
            {"provider", provider_name(stage.selected_provider())}
        };
    }

    nlohmann::json Runtime::start_request()
    {
        auto& entry = active_session();
        if (!entry.stage) throw std::logic_error("no declared request stage");
        auto stage = std::move(*entry.stage);
        entry.stage.reset();
        return {{"turn_id", sessions::start_request(*entry.session, std::move(stage))}};
    }

    nlohmann::json Runtime::request_status()
    {
        auto& entry = active_session();
        const auto status = sessions::request_status(*entry.session);
        return {{"turn_id", status.turn_id}, {"model_finished", status.model_finished},
            {"tools_seen", status.tools_seen}, {"tools_completed", status.tools_completed},
            {"next_tool", status.next_tool ? *status.next_tool : nlohmann::json(nullptr)},
            {"context_usage", status.context_usage}, {"context_limit", status.context_limit},
            {"checkpoint_exact", status.checkpoint_exact}};
    }

    nlohmann::json Runtime::approve_tool(const nlohmann::json& payload)
    {
        auto& entry = active_session();
        sessions::approve_tool(*entry.session, payload.at("turn_id").get<std::uint64_t>(),
            payload.at("tool_index").get<std::uint64_t>());
        return request_status();
    }

    nlohmann::json Runtime::complete_request(const nlohmann::json& payload)
    {
        auto& entry = active_session();
        sessions::complete_request(*entry.session, payload.at("turn_id").get<std::uint64_t>());
        return nlohmann::json::object();
    }
}
