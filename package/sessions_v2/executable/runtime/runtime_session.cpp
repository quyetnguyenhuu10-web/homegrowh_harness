#include "runtime.h"

#include "config_parser.h"
#include "wire_json.h"

#include <exception>
#include <stdexcept>
#include <utility>

namespace sessions_v2_runtime
{
nlohmann::json Runtime::register_session(nlohmann::json&& payload)
{
    std::lock_guard lock(session_lifetime_mutex_);
    if (session_.has_value())
        throw std::logic_error("session is already registered");

    require_no_pending_stage();
    // One runtime can handle consecutive Sends. A closed/cancelled Session
    // must not pass its old stop request into a newly registered Session.
    if (close_source_.stop_requested())
        close_source_ = std::stop_source{};
    sessions_v2::SessionConfig config = parse_session_config(std::move(payload));
    config.close_token = close_source_.get_token();
    session_.emplace(sessions_v2::register_session(std::move(config)));

    return nlohmann::json{{"state", state_name()}};
}

nlohmann::json Runtime::close()
{
    std::lock_guard lock(session_lifetime_mutex_);
    // TerminalRegistry with an explicit terminal_owner_id is held by the
    // runtime-wide owner store, not by SessionData. Do not close it here.
    request_close();
    require_session();

    request_stage_.reset();

    sessions_v2::SessionResult result = sessions_v2::close_session(std::move(*session_));
    session_.reset();

    return nlohmann::json{{"history_message_count", result.history.size()},
                          {"history_fingerprint", std::move(result.history_fingerprint)},
                          {"history", std::move(result.history)},
                          {"usage", usage_json(result.usage)}};
}

nlohmann::json Runtime::cancel()
{
    require_session();
    // Signal was requested by the IPC reader before this command entered
    // the potentially busy executor. This second call is idempotent.
    sessions_v2::cancel_session(*session_);
    std::exception_ptr finalize_error;
    try
    {
        (void)sessions_v2::finalize_cancelled_tool_results(*session_);
    }
    catch (...)
    {
        finalize_error = std::current_exception();
    }
    // Reuse the Session's existing close/RAII path. A submitted stop is
    // not a successful close; all workers must have joined first. A
    // missing-result emission failure must not strand the native Session.
    (void)close();
    if (finalize_error)
        std::rethrow_exception(finalize_error);
    return {{"cancel_requested", true}};
}
} // namespace sessions_v2_runtime
