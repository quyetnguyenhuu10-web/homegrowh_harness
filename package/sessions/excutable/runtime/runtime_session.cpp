#include "runtime.h"

#include "config_parser.h"
#include "wire_json.h"

#include <stdexcept>
#include <utility>

namespace sessions_runtime
{
    nlohmann::json Runtime::register_session(
        nlohmann::json&& payload)
    {
        if (!sessions_.empty())
            throw std::logic_error("sessions are already registered");

        require_no_pending_stage();
        auto config = parse_runtime_config(std::move(payload));
        for (std::size_t index = 0; index < config.sessions.size(); ++index)
        {
            config.sessions[index].close_token = close_source_.get_token();
            config.sessions[index].session_id = index;
        }
        auto registered = nlohmann::json::array();
        std::vector<std::unique_ptr<SessionSlot>> entries;
        entries.reserve(config.sessions.size());
        for (std::size_t index = 0; index < config.sessions.size(); ++index)
        {
            registered.push_back({{"session_id", index}, {"state", "registering"}});
            entries.push_back(std::make_unique<SessionSlot>());
        }
        sessions_ = std::move(entries);
        try
        {
            registrar_ = std::jthread([this, config = std::move(config)]() mutable
            { register_workspaces(std::move(config)); });
        }
        catch (...)
        {
            sessions_.clear();
            throw;
        }
        return {{"sessions", std::move(registered)}};
    }

    nlohmann::json Runtime::close()
    {
        request_close();
        if (sessions_.empty()) throw std::logic_error("sessions are not registered");
        if (registrar_.joinable()) registrar_.join();
        auto closed = nlohmann::json::array();
        for (std::size_t index = 0; index < sessions_.size(); ++index)
        {
            auto& entry = *sessions_[index];
            entry.stage.reset();
            if (!entry.session) continue;
            auto result = sessions::close_session(std::move(*entry.session));
            closed.push_back({{"session_id", index}, {"history", std::move(result.history)},
                {"usage", usage_json(result.usage)}});
        }
        sessions_.clear();
        return {{"sessions", std::move(closed)}};
    }
}
