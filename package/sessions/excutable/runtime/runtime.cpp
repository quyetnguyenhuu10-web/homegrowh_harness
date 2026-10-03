#include "runtime.h"

#include "wire_json.h"

#include <stdexcept>
#include <utility>

namespace sessions_runtime
{
    Runtime::~Runtime()
    {
        request_close();
        if (registrar_.joinable()) registrar_.join();
    }

    void Runtime::request_close() noexcept
    {
        close_source_.request_stop();
        registration_ready_.notify_all();
    }

    bool Runtime::execute(Command&& command)
    {
        active_session_id_.reset();
        if (command.id <= last_command_id_)
        {
            emit_failed(
                command,
                std::make_exception_ptr(std::invalid_argument(
                    "command id must increase monotonically")));
            return false;
        }
        last_command_id_ = command.id;

        try
        {
            nlohmann::json result;
            if (command.opcode != CommandOpcode::register_session && command.opcode != CommandOpcode::close)
                active_session_id_ = command.payload.at("session_id").get<std::uint64_t>();

            switch (command.opcode)
            {
                case CommandOpcode::register_session:
                    result = register_session(std::move(command.payload));
                    break;
                case CommandOpcode::declare_request:
                    result = declare_request();
                    break;
                case CommandOpcode::start_request: result = start_request(); break;
                case CommandOpcode::request_status: result = request_status(); break;
                case CommandOpcode::approve_tool: result = approve_tool(command.payload); break;
                case CommandOpcode::complete_request: result = complete_request(command.payload); break;
                case CommandOpcode::close:
                    result = close();
                    emit_finished(
                        command,
                        std::move(result),
                        "closed");
                    return true;
                default:
                    throw sessions::ErrorException(sessions::Error{
                        "session_runtime", "execute", "protocol_error",
                        "Command opcode is unsupported",
                        {{{"opcode", static_cast<std::uint8_t>(command.opcode)}}}, {}});
            }

            emit_finished(command, std::move(result),
                command.opcode == CommandOpcode::register_session ? "registering" : nullptr);
            return false;
        }
        catch (...)
        {
            emit_failed(command, std::current_exception());
            return false;
        }
    }

    Runtime::SessionSlot& Runtime::active_session()
    {
        if (!active_session_id_ || *active_session_id_ >= sessions_.size())
            throw std::logic_error("session_id is not registered");
        auto& entry = *sessions_[static_cast<std::size_t>(*active_session_id_)];
        std::unique_lock lock(registration_mutex_);
        registration_ready_.wait(lock, [&] { return entry.ready || close_source_.stop_requested(); });
        if (!entry.ready) throw sessions::ErrorException(sessions::Error{
            "session_runtime", "register_session", "cancelled", "Session registration was cancelled", {}, {}});
        if (entry.failure) std::rethrow_exception(entry.failure);
        return entry;
    }

    void Runtime::require_no_pending_stage() const
    {
        if (
            active_session_id_ && *active_session_id_ < sessions_.size()
                && sessions_[static_cast<std::size_t>(*active_session_id_)]->stage.has_value())
        {
            throw std::logic_error(
                "a declared stage is still pending");
        }
    }

    std::string Runtime::state_name() const
    {
        std::lock_guard lock(registration_mutex_);
        if (sessions_.empty())
            return "unregistered";
        if (!active_session_id_ || *active_session_id_ >= sessions_.size())
        {
            for (const auto& entry : sessions_) if (!entry->ready) return "registering";
            return "registered";
        }
        const auto& entry = *sessions_[static_cast<std::size_t>(*active_session_id_)];
        if (!entry.ready) return "registering";
        return entry.failure ? "closed" : session_state_name(entry.session->state());
    }
}
