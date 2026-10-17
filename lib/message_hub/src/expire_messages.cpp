#include "expire_messages.h"
namespace message_hub::detail {
std::vector<Receipt> expire_messages(HubState& state, std::size_t worker) {
    std::vector<Receipt> receipts;
    std::lock_guard guard(state.mutex);
    const auto now = Clock::now();
    for (auto it = state.inflight.begin(); it != state.inflight.end();) {
        const auto& pending = *it->second;
        if (pending.worker != worker || !pending.sent || now < pending.deadline) {
            ++it;
            continue;
        }
        auto reply = state.addresses.find(pending.reply_address);
        if (!pending.reply_address.empty() && reply != state.addresses.end())
            receipts.push_back({reply->second.owner, reply->second.address, pending.id, "unconfirmed"});
        it = state.inflight.erase(it);
    }
    return receipts;
}
}
