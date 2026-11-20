#pragma once

// Test composition binds the same production EventPort operation addresses.
// No substitute event queue, fake normalizer, or process-global test fallback.
#include <event_port_capabilities.contract.h>

inline sessions_v2::detail::EventPortCapabilities test_event_port()
{
    using Port = sessions_v2::detail::EventPortCapabilities;
    return {
        static_cast<decltype(Port::register_operation)>(&event_port::port),
        static_cast<decltype(Port::read_operation)>(&event_port::port),
        static_cast<decltype(Port::emit_operation)>(&event_port::port),
        static_cast<decltype(Port::close_operation)>(&event_port::port)};
}
