#include "enqueue_message.h"
namespace message_hub::detail {
Result<Enqueued> enqueue_message(HubState& state, const std::shared_ptr<Transport>& sender,
                                  const std::string& address, std::span<const std::uint8_t> payload,
                                  const std::string& reply_address) {
    std::lock_guard guard(state.mutex);
    auto target = state.addresses.find(address);
    if (target == state.addresses.end())
        return Result<Enqueued>::failure(failure("send", "address_not_found", "Destination address not registered", {{{"address", address}}}));
    if (target->second.queued.size() >= state.config.max_queued_per_address)
        return Result<Enqueued>::failure(failure("send", "buffer_full", "Address buffer is full", {{{"address", address}}}));
    if (!reply_address.empty()) {
        auto reply = state.addresses.find(reply_address);
        if (reply == state.addresses.end() || reply->second.owner != sender)
            return Result<Enqueued>::failure(failure("send", "permission_denied", "Reply address is not owned by sender", {{{"reply_address", reply_address}}}));
    }
    auto id = "message-" + std::to_string(state.next_message++);
    const auto worker = target->second.worker;
    auto pending = std::make_shared<Pending>();
    pending->id = id;
    pending->address = address;
    pending->reply_address = reply_address;
    pending->payload.assign(payload.begin(), payload.end());
    pending->target = target->second.owner;
    pending->worker = worker;
    target->second.queued.push_back(pending);
    if (!target->second.scheduled) {
        target->second.scheduled = true;
        state.workers[worker]->ready.push_back(address);
    }
    Enqueued result{id, worker, std::nullopt};
    if (!reply_address.empty()) result.accepted = Receipt{sender, reply_address, id, "accepted"};
    return Result<Enqueued>::success(std::move(result));
}
}
