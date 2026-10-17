#pragma once

#include "mailbox/mailbox.h"
#include "registry/registry.h"

namespace event_port::detail
{
    // Public-only adaptation of owned registration storage to a borrowed slot.
    // Neither leaf includes or knows the other leaf's contract.
    inline MailboxView mailbox_for(RegistrationState& state) noexcept
    {
        return {state.mutex, state.readable, state.writable, state.pending, state.closed};
    }
}
