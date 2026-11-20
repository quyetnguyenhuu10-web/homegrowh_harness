#include "session_internal.h"
#include <error/error.shared_leaf.h>
#include <event_port>
#include <limits>
#include <stdexcept>
#include <system_error>
#include <string_view>
#include <utility>
#include <vector>

namespace sessions_v2::detail
{
SessionData::~SessionData() = default;
} // namespace sessions_v2::detail


namespace sessions_v2::detail
{
    namespace
    {
        const char* state_name(SessionState state) noexcept
        {
            switch (state)
            {
                case SessionState::request: return "request";
                case SessionState::finished: return "finished";
                case SessionState::closed: return "closed";
                case SessionState::streaming: return "streaming";
            }
            return "unknown";
        }

    }

    void require_state(SessionData& data, SessionState expected)
    {
        if (data.state != expected)
        {
            throw std::logic_error(
                std::string("sessions_v2 stage mismatch: expected ") +
                state_name(expected) +
                ", current " +
                state_name(data.state));
        }
    }

    void require_not_cancelled(const SessionData& data, const char* operation)
    {
        if (data.session_timeout.expired())
            throw ErrorException(Error{"sessions_v2", operation, "timeout", "Session exceeded its timeout",
                {{{"timeout_ms", data.session_timeout_ms}}}, {}});
        if (data.close_token.stop_requested())
            throw ErrorException(Error{"sessions_v2", operation, "cancelled",
                "Session cancellation was requested", {}, {}});
    }

    std::uint64_t declare_stage(SessionData& data)
    {
        const std::uint64_t token = data.next_stage_token++;
        data.active_stage_token = token;
        return token;
    }

    void require_stage(
        SessionData& data,
        SessionState expected,
        std::uint64_t generation,
        std::uint64_t token)
    {
        require_state(data, expected);
        if (generation != data.generation || token != data.active_stage_token)
            throw std::logic_error("sessions_v2 stage is stale");
    }

    void commit_stage(SessionData& data, SessionState next_state) noexcept
    {
        data.active_stage_token = 0;
        ++data.generation;
        data.state = next_state;
    }

    void fail_session(
        SessionData& data,
        std::exception_ptr exception) noexcept
    {
        if (data.state == SessionState::closed)
            return;

        data.failure = SessionFailure{
            std::move(exception),
            data.state
        };

        data.cancel_source.request_stop();
        data.session_timeout.cancel();
        data.tool_handler.cancel_worker();
        if (data.streaming_turn)
        {
            // A failed streaming command can destroy StreamingTurn before a
            // later queued cancel is executed. Retain provider-assigned IDs
            // so only an explicit cancellation can reconcile missing results
            // through ToolCallHandler, never by inventing provider history.
            data.streaming_turn->cancel();
            try { data.pending_tools_on_cancel = data.streaming_turn->unresolved_calls(); }
            catch (...) { data.pending_tool_capture_failure = std::current_exception(); }
        }
        data.streaming_turn.reset();
        data.active_stage_token = 0;
        ++data.generation;
        data.state = SessionState::closed;
    }

}

namespace sessions_v2::detail
{
namespace
{
const char* session_failure_phase(SessionState state) noexcept
{
    switch (state)
    {
    case SessionState::request:
        return "request";
    case SessionState::finished:
        return "finished";
    case SessionState::closed:
        return "closed";
    case SessionState::streaming:
        return "streaming";
    }
    return "unknown";
}
} // namespace

void emit_session_failure(const EventPortCapabilities& port, const SessionFailure& failure) noexcept
{
    try
    {
        const char* phase = session_failure_phase(failure.state);
        nlohmann::json payload = {{"phase", phase}, {"error", exception_error(phase, failure.exception)}};
        checked_port(port,
            event_port::Emit{"sessions_v2", event_port::Level::error, "failed", {}, std::move(payload)});
    }
    catch (...)
    {
    }
}
} // namespace sessions_v2::detail

namespace sessions_v2::detail
{
SessionTimeout::SessionTimeout(std::uint32_t timeout_ms, std::stop_source& cancellation)
    : deadline_(std::chrono::steady_clock::now() + std::chrono::milliseconds(timeout_ms)),
      watchdog_(
          [this, timeout_ms, &cancellation]
          {
              std::unique_lock lock(mutex_);
              if (timeout_ms == (std::numeric_limits<std::uint32_t>::max)())
              {
                  wake_.wait(lock, [this] { return cancelled_; });
                  return;
              }
              for (;;)
              {
                  if (cancelled_)
                      return;
                  if (suspended_)
                  {
                      wake_.wait(lock, [this] { return cancelled_ || !suspended_; });
                      continue;
                  }
                  if (std::chrono::steady_clock::now() >= deadline_)
                      break;
                  wake_.wait_until(lock, deadline_);
              }
              expired_ = true;
              lock.unlock(); // The cancellation callback may call cancel().
              cancellation.request_stop();
          })
{
}
SessionTimeout::~SessionTimeout()
{
    cancel();
    if (watchdog_.joinable())
        watchdog_.join();
}
void SessionTimeout::cancel() noexcept
{
    {
        std::lock_guard lock(mutex_);
        cancelled_ = true;
    }
    wake_.notify_all();
}
void SessionTimeout::suspend() noexcept
{
    {
        std::lock_guard lock(mutex_);
        if (suspended_ || cancelled_)
            return;
        suspended_ = true;
        suspended_at_ = std::chrono::steady_clock::now();
    }
    wake_.notify_all();
}
void SessionTimeout::resume() noexcept
{
    {
        std::lock_guard lock(mutex_);
        if (!suspended_)
            return;
        deadline_ += std::chrono::steady_clock::now() - suspended_at_;
        suspended_ = false;
    }
    wake_.notify_all();
}
} // namespace sessions_v2::detail


namespace sessions_v2::detail
{
namespace
{
void emit(const EventPortCapabilities& port, const char* type, std::uint64_t command_id,
          std::uint64_t pause_id, const std::string& loop_id)
{
    event_port::References refs;
    refs.emplace_back(std::string("command_id"), std::to_string(command_id));
    checked_port(port,
        event_port::Emit{"sessions_v2",
                         event_port::Level::info,
                         type,
                         std::move(refs),
                         {{"command_id", command_id}, {"pause_id", pause_id}, {"loop_id", loop_id}}});
}
} // namespace

bool RequestDispatch::pause(std::uint64_t command_id, std::string_view loop_id)
{
    std::lock_guard lock(mutex_);
    if (paused_)
        return false;
    loop_id_ = loop_id;
    // Publish under the admission lock: no waiter/resume can overtake this event.
    emit(port_, "session_pause_requested", command_id, command_id, loop_id_);
    pause_id_ = command_id;
    announced_ = false;
    paused_ = true;
    return true;
}

bool RequestDispatch::resume(std::uint64_t command_id)
{
    {
        std::lock_guard lock(mutex_);
        if (!paused_)
            return false;
        if (!announced_)
            throw ErrorException(Error{"sessions_v2",
                                       "resume_session",
                                       "state_error",
                                       "Session has not reached its pause boundary",
                                       {},
                                       {}});
        emit(port_, "session_resumed", command_id, pause_id_, loop_id_);
        paused_ = false;
        announced_ = false;
    }
    changed_.notify_all();
    return true;
}

void RequestDispatch::await_admission(std::stop_token cancellation)
{
    // Acquire the same mutex in the stop callback to avoid a lost cancellation
    // between checking the predicate and entering the condition-variable wait.
    std::stop_callback wake(cancellation,
                            [this]
                            {
                                std::lock_guard lock(mutex_);
                                changed_.notify_all();
                            });
    std::unique_lock lock(mutex_);
    if (paused_ && !cancellation.stop_requested() && !announced_)
    {
        emit(port_, "session_paused", pause_id_, pause_id_, loop_id_);
        announced_ = true;
    }
    changed_.wait(lock, [&] { return !paused_ || cancellation.stop_requested(); });
    if (cancellation.stop_requested())
        throw ErrorException(Error{"sessions_v2",
                                   "request_dispatch",
                                   "cancelled",
                                   "Session closed while waiting to dispatch a request",
                                   {},
                                   {}});
    // Unlocking grants this request admission. Pause linearizes at the same lock.
}
} // namespace sessions_v2::detail
