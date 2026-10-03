#include "command.h"

#include <session>
#include <stdexcept>

namespace sessions_runtime
{
    namespace
    {
        std::uint64_t unsigned_integer(
            const nlohmann::json& value,
            const char* field)
        {
            if (value.is_number_unsigned())
                return value.get<std::uint64_t>();

            if (value.is_number_integer())
            {
                const std::int64_t signed_value =
                    value.get<std::int64_t>();
                if (signed_value >= 0)
                    return static_cast<std::uint64_t>(signed_value);
            }

            throw std::invalid_argument(
                std::string(field) + " must be an unsigned integer");
        }

        CommandOpcode opcode_from_integer(std::uint64_t value)
        {
            switch (value)
            {
                case 1:
                case 2:
                case 8:
                case 9:
                case 10:
                case 11:
                case 12:
                    return static_cast<CommandOpcode>(value);
                default:
                    throw sessions::ErrorException(sessions::Error{
                        "session_runtime", "decode_command", "protocol_error",
                        "Command opcode is unsupported", {{{"opcode", value}}}, {}});
            }
        }
    }

    Command decode_command(const std::vector<std::uint8_t>& bytes)
    {
        if (bytes.empty())
            throw std::invalid_argument("command frame is empty");

        nlohmann::json decoded = nlohmann::json::from_cbor(bytes);
        if (!decoded.is_array())
            throw std::invalid_argument("command must be a CBOR array");
        if (decoded.size() < 2 || decoded.size() > 3)
        {
            throw std::invalid_argument(
                "command must contain 2 or 3 fields");
        }

        Command command;
        command.id = unsigned_integer(decoded.at(0), "command id");
        if (command.id == 0)
            throw std::invalid_argument("command id must be positive");

        command.opcode = opcode_from_integer(
            unsigned_integer(decoded.at(1), "command opcode"));

        if (command.opcode != CommandOpcode::close)
        {
            if (decoded.size() != 3)
            {
                throw std::invalid_argument(
                    "command requires a payload");
            }
            command.payload = std::move(decoded.at(2));
            if (command.opcode != CommandOpcode::register_session)
            {
                const auto& payload = command.payload;
                const bool approve = command.opcode == CommandOpcode::approve_tool;
                const bool turn = approve || command.opcode == CommandOpcode::complete_request;
                const std::size_t fields = approve ? 3 : turn ? 2 : 1;
                if (!payload.is_object() || payload.size() != fields || !payload.contains("session_id")
                    || (turn && !payload.contains("turn_id")) || (approve && !payload.contains("tool_index")))
                    throw std::invalid_argument("session control payload is invalid");
                (void)unsigned_integer(payload.at("session_id"), "session_id");
                if (turn && unsigned_integer(payload.at("turn_id"), "turn_id") == 0)
                    throw std::invalid_argument("turn_id must be positive");
                if (approve) (void)unsigned_integer(payload.at("tool_index"), "tool_index");
            }
        }
        else if (decoded.size() != 2)
        {
            throw std::invalid_argument(
                "command opcode does not accept a payload");
        }

        return command;
    }

    const char* command_name(CommandOpcode opcode) noexcept
    {
        switch (opcode)
        {
            case CommandOpcode::register_session:
                return "register_session";
            case CommandOpcode::declare_request:
                return "declare_request";
            case CommandOpcode::close:
                return "close";
            case CommandOpcode::start_request: return "start_request";
            case CommandOpcode::request_status: return "request_status";
            case CommandOpcode::approve_tool: return "approve_tool";
            case CommandOpcode::complete_request: return "complete_request";
        }
        return "unknown";
    }
}
