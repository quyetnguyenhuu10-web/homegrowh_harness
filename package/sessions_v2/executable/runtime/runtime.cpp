#include "runtime.h"

#include "wire_json.h"

#include <stdexcept>
#include <utility>

namespace sessions_v2_runtime
{
void Runtime::request_close() noexcept { request_cancel(); }

void Runtime::request_cancel() noexcept { close_source_.request_stop(); }

void Runtime::request_cancel(const Command& command)
{
    // The reader calls this before enqueueing: cancellation interrupts
    // provider/tool I/O even while the command executor is blocked.
    emit_cancel_event(command, "cancel_started");
    request_cancel();
}

void Runtime::accept_intervention(const Command& command)
{
    try
    {
        if (command.opcode != CommandOpcode::enqueue_user_message)
            throw std::logic_error("Not an intervention command");
        std::lock_guard lock(session_lifetime_mutex_);
        require_session();
        auto receipt =
            sessions_v2::enqueue_user_message(*session_, command.payload.at("input_id").get<std::string>(),
                                              command.payload.at("content").get<std::string>());
        emit_finished(command, std::move(receipt));
    }
    catch (...)
    {
        emit_failed(command, std::current_exception());
    }
}

void Runtime::accept_pause_control(const Command& command)
{
    try
    {
        std::lock_guard lock(session_lifetime_mutex_);
        require_session();
        bool changed = false;
        if (command.opcode == CommandOpcode::pause_session)
            changed = sessions_v2::pause_session(*session_, command.id);
        else if (command.opcode == CommandOpcode::resume_session)
            changed = sessions_v2::resume_session(*session_, command.id);
        else
            throw std::logic_error("Not a pause control command");
        emit_finished(command, {{"changed", changed}});
    }
    catch (...)
    {
        emit_failed(command, std::current_exception());
    }
}

bool Runtime::execute(Command&& command)
{
    if (command.id <= last_command_id_)
    {
        emit_failed(command,
                    std::make_exception_ptr(std::invalid_argument("command id must increase monotonically")));
        return false;
    }
    last_command_id_ = command.id;

    try
    {
        nlohmann::json result;

        switch (command.opcode)
        {
        case CommandOpcode::register_session:
            result = register_session(std::move(command.payload));
            break;
        case CommandOpcode::declare_request:
            result = declare_request();
            break;
        case CommandOpcode::start_request:
            result = start_request();
            break;
        case CommandOpcode::retry_request:
            result = retry_request(command.payload);
            break;
        case CommandOpcode::request_status:
            result = request_status();
            break;
        case CommandOpcode::approve_tool:
            result = approve_tool(command.payload);
            break;
        case CommandOpcode::approve_tools:
            result = approve_tools(command.payload);
            break;
        case CommandOpcode::external_tool_result:
            result = external_tool_result(command.payload);
            break;
        case CommandOpcode::grant_sandbox_write:
            result = grant_sandbox_write(command.payload);
            break;
        case CommandOpcode::grant_terminal_unsandboxed:
            result = grant_terminal_unsandboxed(command.payload);
            break;
        case CommandOpcode::complete_request:
            result = complete_request(command.payload);
            break;
        case CommandOpcode::cancel_session:
            result = cancel();
            emit_cancel_event(command, "cancel_finished");
            emit_finished(command, std::move(result), "closed");
            // SESSION_V2_TERMINAL_NOTE(2026-10-12): this process may
            // host the next Send for the same conversation. Command IDs
            // therefore remain monotonic for the whole resident runtime,
            // even though the Session itself has been destroyed.
            return false;
        case CommandOpcode::enqueue_user_message:
            // The executor is intentionally not the mailbox ingress:
            // main's addressed reader handles this opcode immediately.
            throw sessions_v2::ErrorException(
                sessions_v2::Error{"session_runtime",
                                   "enqueue_user_message",
                                   "protocol_error",
                                   "Intervention command must enter through the runtime reader",
                                   {},
                                   {}});
        case CommandOpcode::close:
            result = close();
            emit_finished(command, std::move(result), "closed");
            // SESSION_V2_TERMINAL_NOTE(2026-10-12): close only the
            // Session. The Message Hub-connected runtime remains alive so a
            // future register_session with the same owner ID may
            // recover its TerminalRegistry. Transport EOF (or the
            // trusted Host's close_runtime) terminates the owner.
            return false;
        default:
            throw sessions_v2::ErrorException(
                sessions_v2::Error{"session_runtime",
                                   "execute",
                                   "protocol_error",
                                   "Command opcode is unsupported",
                                   {{{"opcode", static_cast<std::uint8_t>(command.opcode)}}},
                                   {}});
        }

        emit_finished(command, std::move(result));
        return false;
    }
    catch (...)
    {
        emit_failed(command, std::current_exception());
        return false;
    }
}

void Runtime::require_session() const
{
    if (!session_.has_value())
        throw std::logic_error("session is not registered");
}

void Runtime::require_no_pending_stage() const
{
    if (request_stage_.has_value())
    {
        throw std::logic_error("a declared stage is still pending");
    }
}

std::string Runtime::state_name() const
{
    if (!session_.has_value())
        return "unregistered";
    return session_state_name(session_->state());
}
} // namespace sessions_v2_runtime
