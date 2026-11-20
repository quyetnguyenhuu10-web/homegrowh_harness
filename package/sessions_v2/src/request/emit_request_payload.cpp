#include "emit_request_payload.h"

#include <event_port>
#include <error/error.shared_leaf.h>

namespace sessions_v2::detail
{
namespace
{
void report_failure(std::uint64_t turn_id, std::string_view loop_id, Error&& error,
                    EmitRequestPort emit_port) noexcept
{
    try
    {
        // One diagnostic attempt, not a retry or an execution failure.
        (void)emit_port(
            event_port::Emit{"sessions_v2",
                             event_port::Level::warning,
                             "request_payload_failed",
                             {},
                             {{"turn_id", turn_id}, {"loop_id", loop_id}, {"error", nlohmann::json(error)}}});
    }
    catch (...)
    { /* A diagnostic channel cannot control Session lifetime. */
    }
}
} // namespace

void emit_request_payload(std::uint64_t turn_id, std::string_view loop_id, const nlohmann::json& new_messages,
                          bool initial_request, EmitRequestPort emit_port) noexcept
{
    try
    {
        event_port::References references;
        references.emplace_back(std::string("loop_id"), std::string(loop_id));
        references.emplace_back(std::string("turn_id"), std::to_string(turn_id));
        auto sent = emit_port(event_port::Emit{
            "sessions_v2",
            event_port::Level::info,
            "request_payload",
            std::move(references),
            {{"version", 1},
             {"turn_id", turn_id},
             {"loop_id", loop_id},
             {"delta", true},
             {"base", "session_config"},
             {"body", {{"messages", initial_request ? nlohmann::json::array() : new_messages}}}}});
        if (sent.error)
            report_failure(turn_id, loop_id, convert_error<Error>(std::move(*sent.error)), emit_port);
    }
    catch (...)
    {
        try
        {
            report_failure(turn_id, loop_id, exception_error("request_payload", std::current_exception()), emit_port);
        }
        catch (...)
        { /* Even error construction is outside Session authority. */
        }
    }
}
} // namespace sessions_v2::detail
