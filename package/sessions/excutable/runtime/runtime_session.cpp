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
        if (session_.has_value())
            throw std::logic_error("session is already registered");

        require_no_pending_stage();
        sessions::SessionConfig config = parse_session_config(std::move(payload));
        config.close_token = close_source_.get_token();
        session_.emplace(sessions::register_session(std::move(config)));

        return nlohmann::json{
            {"state", state_name()}
        };
    }

    nlohmann::json Runtime::close()
    {
        request_close();
        require_session();

        request_stage_.reset();

        sessions::SessionResult result =
            sessions::close_session(std::move(*session_));
        session_.reset();

        return nlohmann::json{
            {"history", std::move(result.history)},
            {"usage", usage_json(result.usage)}
        };
    }

    nlohmann::json Runtime::cancel()
    {
        require_session();
        // Signal was requested by the IPC reader before this command entered
        // the potentially busy executor. This second call is idempotent.
        sessions::cancel_session(*session_);
        // Reuse the Session's existing close/RAII path. A submitted stop is
        // not a successful close; all workers must have joined first.
        (void)close();
        return {{"cancel_requested", true}};
    }
}
