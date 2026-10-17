#pragma once

#include "../error/schema.h"

#include <condition_variable>
#include <memory>
#include <mutex>
#include <string>

namespace event_port::detail
{
    // Borrows one slot. The public operation retains its owning registration
    // while waiting; payload ownership is shared without knowing its type.
    struct MailboxView
    {
        std::mutex& mutex;
        std::condition_variable& readable;
        std::condition_variable& writable;
        std::shared_ptr<const void>& pending;
        bool& closed;
    };

    Result<std::shared_ptr<const void>> read_mailbox(
        const MailboxView& mailbox, const std::string& package);
    Result<void> deliver_mailbox(
        const MailboxView& mailbox, const std::shared_ptr<const void>& event);
    Result<void> close_mailbox(const MailboxView& mailbox, bool discard_pending);
}
