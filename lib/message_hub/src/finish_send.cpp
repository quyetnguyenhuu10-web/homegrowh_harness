#include "finish_send.h"
namespace message_hub::detail {
std::optional<Receipt> finish_send(HubState& state, const std::shared_ptr<Pending>& pending, bool written) {
    std::lock_guard guard(state.mutex);
    auto found = state.inflight.find(pending->id);
    if (found == state.inflight.end()) return std::nullopt; // Already ACKed or released by disconnect.
    if (written) {
        pending->sent = true;
        if (pending->ack_received_before_send_completion) {
            state.inflight.erase(found);
            auto reply = state.addresses.find(pending->reply_address);
            if (pending->reply_address.empty() || reply == state.addresses.end()) return std::nullopt;
            return Receipt{reply->second.owner, reply->second.address, pending->id, "delivered"};
        }
        pending->deadline = Clock::now() + state.config.ack_timeout;
        return std::nullopt;
    }
    state.inflight.erase(found);
    auto reply = state.addresses.find(pending->reply_address);
    if (pending->reply_address.empty() || reply == state.addresses.end()) return std::nullopt;
    return Receipt{reply->second.owner, reply->second.address, pending->id, "failed"};
}
}
