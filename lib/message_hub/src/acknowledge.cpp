#include "acknowledge.h"
namespace message_hub::detail {
Result<std::optional<Receipt>> acknowledge(HubState& state, const std::shared_ptr<Transport>& sender, const std::string& id) {
    std::lock_guard guard(state.mutex);
    auto found = state.inflight.find(id);
    if (found == state.inflight.end())
        return Result<std::optional<Receipt>>::failure(failure("ack", "unknown_message", "Message not awaiting ACK", {{{"message_id", id}}}));
    if (found->second->target != sender)
        return Result<std::optional<Receipt>>::failure(failure("ack", "permission_denied", "ACK belongs to another connection", {{{"message_id", id}}}));
    if (!found->second->sent) {
        // ACK may arrive while the other thread finishes its write.
        // Wait for that result before claiming the message was delivered.
        if (found->second->ack_received_before_send_completion)
            return Result<std::optional<Receipt>>::failure(failure("ack", "duplicate_ack", "Duplicate ACK"));
        found->second->ack_received_before_send_completion = true;
        return Result<std::optional<Receipt>>::success(std::nullopt);
    }
    auto pending = std::move(found->second);
    state.inflight.erase(found);
    auto reply = state.addresses.find(pending->reply_address);
    if (pending->reply_address.empty() || reply == state.addresses.end())
        return Result<std::optional<Receipt>>::success(std::nullopt);
    return Result<std::optional<Receipt>>::success(Receipt{reply->second.owner, reply->second.address, id, "delivered"});
}
}
