#pragma once

// A Session owner supplies the genuine EventPort operations by value, not a
// process-global service locator. All four pointers are required.
#include <event_port>

namespace tool_dispatcher::native
{
struct EventPortCapabilities final
{
    event_port::Result<event_port::Registration> (*register_operation)(event_port::Register&&);
    event_port::Result<event_port::EventPtr> (*read_operation)(event_port::Read&&);
    event_port::Result<event_port::EventPtr> (*emit_operation)(event_port::Emit&&);
    event_port::Result<void> (*close_operation)(event_port::Close&&);

    [[nodiscard]] bool complete() const noexcept
    {
        return register_operation && read_operation && emit_operation && close_operation;
    }
};
} // namespace tool_dispatcher::native
