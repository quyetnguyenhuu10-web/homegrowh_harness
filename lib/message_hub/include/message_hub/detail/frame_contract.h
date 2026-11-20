#pragma once

#include <message_hub/message_hub.h>

// Internal, declaration-only binary frame contract shared by the native
// transport codec and the client response mailbox. The public Message Hub
// facade deliberately does not include or expose this protocol type.
namespace message_hub::detail
{
enum class FrameKind : std::uint8_t
{
    command = 1,
    result = 2,
    data = 3,
    receipt = 4,
    ready = 5
};
enum class Operation : std::uint8_t
{
    none = 0,
    register_address = 1,
    send = 2,
    unregister_address = 3,
    ack = 4,
    receive = 5,
    close = 6
};
struct Frame
{
    FrameKind kind = FrameKind::command;
    Operation operation = Operation::none;
    std::uint64_t request_id = 0;
    bool ok = true;
    std::string address;
    std::string handle;
    std::string reply_address;
    std::string message_id;
    std::string status;
    Bytes payload;
    std::int64_t timeout_ms = -1;
    std::uint32_t workers = 0;
    std::optional<Error> error;
};
} // namespace message_hub::detail
