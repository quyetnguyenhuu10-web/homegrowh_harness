#include "mailbox.h"
#include "../error/error.shared_leaf.h"

#include <utility>

namespace event_port::detail
{
Result<std::shared_ptr<const void>> read_mailbox(const MailboxView& mailbox, const std::string& package)
{
    return guard<std::shared_ptr<const void>>(
        "read",
        [&]() -> Result<std::shared_ptr<const void>>
        {
            std::unique_lock lock(mailbox.mutex);
            mailbox.readable.wait(lock, [&] { return mailbox.closed || mailbox.pending != nullptr; });
            if (mailbox.closed && mailbox.pending == nullptr)
                return Result<std::shared_ptr<const void>>::failure(Error{"event_port",
                                                                          "read",
                                                                          "registration_closed",
                                                                          "Registration is closed",
                                                                          {{{"package", package}}},
                                                                          {}});
            auto event = std::move(mailbox.pending);
            lock.unlock();
            mailbox.writable.notify_one();
            return Result<std::shared_ptr<const void>>::success(std::move(event));
        });
}

Result<void> deliver_mailbox(const MailboxView& mailbox, const std::shared_ptr<const void>& event)
{
    return guard<void>("deliver_event",
                       [&]() -> Result<void>
                       {
                           std::unique_lock lock(mailbox.mutex);
                           mailbox.writable.wait(lock, [&]
                                                 { return mailbox.closed || mailbox.pending == nullptr; });
                           if (mailbox.closed)
                               return Result<void>::success();
                           mailbox.pending = event;
                           lock.unlock();
                           mailbox.readable.notify_one();
                           return Result<void>::success();
                       });
}

Result<void> close_mailbox(const MailboxView& mailbox, bool discard_pending)
{
    auto result = guard<void>("close_registration",
                              [&]() -> Result<void>
                              {
                                  std::lock_guard lock(mailbox.mutex);
                                  mailbox.closed = true;
                                  if (discard_pending)
                                      mailbox.pending.reset();
                                  return Result<void>::success();
                              });
    mailbox.readable.notify_all();
    mailbox.writable.notify_all();
    return result;
}
} // namespace event_port::detail
