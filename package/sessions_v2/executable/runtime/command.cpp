#include "command.h"

#include <session_v2>
#include <stdexcept>
#include <set>

namespace sessions_v2_runtime
{
namespace
{
std::uint64_t unsigned_integer(const nlohmann::json& value, const char* field)
{
    if (value.is_number_unsigned())
        return value.get<std::uint64_t>();

    if (value.is_number_integer())
    {
        const std::int64_t signed_value = value.get<std::int64_t>();
        if (signed_value >= 0)
            return static_cast<std::uint64_t>(signed_value);
    }

    throw std::invalid_argument(std::string(field) + " must be an unsigned integer");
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
    case 13:
    case 14:
    case 17:
    case 18:
    case 19:
    case 20:
    case 21:
    case 22:
    case 23:
        return static_cast<CommandOpcode>(value);
    default:
        throw sessions_v2::ErrorException(sessions_v2::Error{"session_runtime",
                                                             "decode_command",
                                                             "protocol_error",
                                                             "Command opcode is unsupported",
                                                             {{{"opcode", value}}},
                                                             {}});
    }
}
} // namespace

Command decode_command(const std::vector<std::uint8_t>& bytes)
{
    if (bytes.empty())
        throw std::invalid_argument("command frame is empty");

    nlohmann::json decoded = nlohmann::json::from_cbor(bytes);
    if (!decoded.is_array())
        throw std::invalid_argument("command must be a CBOR array");
    if (decoded.size() < 2 || decoded.size() > 3)
    {
        throw std::invalid_argument("command must contain 2 or 3 fields");
    }

    Command command;
    command.id = unsigned_integer(decoded.at(0), "command id");
    if (command.id == 0)
        throw std::invalid_argument("command id must be positive");

    command.opcode = opcode_from_integer(unsigned_integer(decoded.at(1), "command opcode"));

    if (command.opcode == CommandOpcode::register_session || command.opcode == CommandOpcode::approve_tool ||
        command.opcode == CommandOpcode::approve_tools ||
        command.opcode == CommandOpcode::grant_sandbox_write ||
        command.opcode == CommandOpcode::grant_terminal_unsandboxed ||
        command.opcode == CommandOpcode::external_tool_result ||
        command.opcode == CommandOpcode::enqueue_user_message ||
        command.opcode == CommandOpcode::complete_request || command.opcode == CommandOpcode::retry_request)
    {
        if (decoded.size() != 3)
        {
            throw std::invalid_argument("command requires a payload");
        }
        command.payload = std::move(decoded.at(2));
        if (command.opcode == CommandOpcode::grant_terminal_unsandboxed)
        {
            const auto& payload = command.payload;
            if (!payload.is_object() || payload.size() != 3 || !payload.contains("turn_id") ||
                !payload.contains("tool_index") || !payload.contains("child_indices") ||
                !payload.at("child_indices").is_array() || payload.at("child_indices").size() > 64)
                throw std::invalid_argument(
                    "grant_terminal_unsandboxed requires turn_id, tool_index, child_indices array");
            if (unsigned_integer(payload.at("turn_id"), "turn_id") == 0)
                throw std::invalid_argument("turn_id must be positive");
            (void)unsigned_integer(payload.at("tool_index"), "tool_index");
            std::set<std::uint64_t> distinct;
            for (const auto& index : payload.at("child_indices"))
                if (!distinct.insert(unsigned_integer(index, "child_index")).second)
                    throw std::invalid_argument("child_indices must be distinct");
        }
        else if (command.opcode == CommandOpcode::retry_request)
        {
            const auto& payload = command.payload;
            if (!payload.is_object() || payload.size() != 4 || !payload.contains("failed_turn_id") ||
                !payload.contains("attempt") || !payload.contains("maximum") ||
                !payload.contains("origin_turn_id"))
                throw std::invalid_argument(
                    "retry_request requires failed_turn_id, origin_turn_id, attempt and maximum");
            if (unsigned_integer(payload.at("failed_turn_id"), "failed_turn_id") == 0)
                throw std::invalid_argument("failed_turn_id must be positive");
            if (unsigned_integer(payload.at("origin_turn_id"), "origin_turn_id") == 0)
                throw std::invalid_argument("origin_turn_id must be positive");
            const auto attempt = unsigned_integer(payload.at("attempt"), "attempt");
            const auto maximum = unsigned_integer(payload.at("maximum"), "maximum");
            if (maximum == 0 || maximum > 100 || attempt == 0 || attempt > maximum)
                throw std::invalid_argument("retry_request attempt/maximum are out of range");
        }
        else if (command.opcode == CommandOpcode::grant_sandbox_write)
        {
            const auto& payload = command.payload;
            if (!payload.is_object() || payload.size() != 1 || !payload.contains("path") ||
                !payload.at("path").is_string() || payload.at("path").get_ref<const std::string&>().empty() ||
                payload.at("path").get_ref<const std::string&>().find('\0') != std::string::npos)
                throw std::invalid_argument("grant_sandbox_write requires an explicit path");
        }
        else if (command.opcode == CommandOpcode::enqueue_user_message)
        {
            const auto& payload = command.payload;
            if (!payload.is_object() || payload.size() != 2 || !payload.contains("input_id") ||
                !payload.at("input_id").is_string() || !payload.contains("content") ||
                !payload.at("content").is_string() ||
                payload.at("input_id").get_ref<const std::string&>().empty() ||
                payload.at("input_id").get_ref<const std::string&>().size() > 256 ||
                payload.at("input_id").get_ref<const std::string&>().find('\0') != std::string::npos ||
                payload.at("content").get_ref<const std::string&>().empty() ||
                payload.at("content").get_ref<const std::string&>().size() > 65536 ||
                payload.at("content").get_ref<const std::string&>().find('\0') != std::string::npos)
                throw std::invalid_argument("enqueue_user_message requires bounded input_id and content");
        }
        else if (command.opcode == CommandOpcode::external_tool_result)
        {
            const auto& payload = command.payload;
            if (!payload.is_object() || payload.size() != 5 || !payload.contains("turn_id") ||
                !payload.contains("tool_index") || !payload.contains("tool_call_id") ||
                !payload.at("tool_call_id").is_string() ||
                payload.at("tool_call_id").get_ref<const std::string&>().empty() ||
                !payload.contains("tool_name") || !payload.at("tool_name").is_string() ||
                !payload.contains("result") || !payload.at("result").is_object())
                throw std::invalid_argument("external_tool_result payload is invalid");
            if (unsigned_integer(payload.at("turn_id"), "turn_id") == 0)
                throw std::invalid_argument("turn_id must be positive");
            (void)unsigned_integer(payload.at("tool_index"), "tool_index");
        }
        else if (command.opcode == CommandOpcode::approve_tools)
        {
            const auto& payload = command.payload;
            if (!payload.is_object() || payload.size() != 2 || !payload.contains("turn_id") ||
                !payload.contains("tool_indices") || !payload.at("tool_indices").is_array() ||
                payload.at("tool_indices").empty() || payload.at("tool_indices").size() > 64)
                throw std::invalid_argument("approve_tools requires 1..64 indices and turn_id");
            if (unsigned_integer(payload.at("turn_id"), "turn_id") == 0)
                throw std::invalid_argument("turn_id must be positive");
            for (const auto& index : payload.at("tool_indices"))
                (void)unsigned_integer(index, "tool_index");
        }
        else if (command.opcode != CommandOpcode::register_session)
        {
            const auto& payload = command.payload;
            const bool approve = command.opcode == CommandOpcode::approve_tool;
            if (!payload.is_object() || payload.size() != (approve ? 2 : 1) || !payload.contains("turn_id") ||
                (approve && !payload.contains("tool_index")))
                throw std::invalid_argument("tool control payload is invalid");
            if (unsigned_integer(payload.at("turn_id"), "turn_id") == 0)
                throw std::invalid_argument("turn_id must be positive");
            if (approve)
                (void)unsigned_integer(payload.at("tool_index"), "tool_index");
        }
    }
    else if (decoded.size() != 2)
    {
        throw std::invalid_argument("command opcode does not accept a payload");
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
    case CommandOpcode::start_request:
        return "start_request";
    case CommandOpcode::request_status:
        return "request_status";
    case CommandOpcode::approve_tool:
        return "approve_tool";
    case CommandOpcode::approve_tools:
        return "approve_tools";
    case CommandOpcode::grant_sandbox_write:
        return "grant_sandbox_write";
    case CommandOpcode::complete_request:
        return "complete_request";
    case CommandOpcode::external_tool_result:
        return "external_tool_result";
    case CommandOpcode::enqueue_user_message:
        return "enqueue_user_message";
    case CommandOpcode::cancel_session:
        return "cancel_session";
    case CommandOpcode::pause_session:
        return "pause_session";
    case CommandOpcode::resume_session:
        return "resume_session";
    case CommandOpcode::retry_request:
        return "retry_request";
    case CommandOpcode::grant_terminal_unsandboxed:
        return "grant_terminal_unsandboxed";
    }
    return "unknown";
}
} // namespace sessions_v2_runtime
