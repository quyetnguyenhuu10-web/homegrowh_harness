#pragma once

#include <cstdint>
#include <vector>

#include <nlohmann/json.hpp>

namespace sessions_v2_runtime
{
enum class CommandOpcode : std::uint8_t
{
    register_session = 1,
    declare_request = 2,

    close = 8,
    start_request = 9,
    request_status = 10,
    approve_tool = 11,
    complete_request = 12,
    cancel_session = 13,
    grant_sandbox_write = 14,
    external_tool_result = 17,
    enqueue_user_message = 18,
    approve_tools = 19,
    pause_session = 20,
    resume_session = 21,
    retry_request = 22,
    grant_terminal_unsandboxed = 23,
};

struct Command final
{
    std::uint64_t id = 0;
    CommandOpcode opcode = CommandOpcode::register_session;
    nlohmann::json payload = nullptr;
};

Command decode_command(const std::vector<std::uint8_t>& bytes);
const char* command_name(CommandOpcode opcode) noexcept;
} // namespace sessions_v2_runtime
