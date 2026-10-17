#include "remove_addresses.h"
#include <unordered_set>
namespace message_hub::detail {
Result<std::vector<Receipt>> remove_addresses(HubState& state, const std::shared_ptr<Transport>& conn,
                                             const std::optional<std::string>& handle) {
    std::vector<Receipt> receipts;
    std::lock_guard guard(state.mutex);
    std::unordered_set<std::string> removed;
    if (handle) {
        for (const auto& [name, reg] : state.addresses)
            if (reg.handle == *handle && reg.owner == conn) removed.insert(name);
        if (removed.empty())
            return Result<std::vector<Receipt>>::failure(failure("unregister", "permission_denied", "Unknown or unowned handle"));
    } else {
        for (const auto& [name, reg] : state.addresses)
            if (reg.owner == conn) removed.insert(name);
    }
    auto receipt = [&](const Pending& msg) {
        if (msg.reply_address.empty() || removed.contains(msg.reply_address)) return;
        auto reply = state.addresses.find(msg.reply_address);
        if (reply != state.addresses.end()) receipts.push_back({reply->second.owner, reply->second.address, msg.id, "failed"});
    };
    for (const auto& address : removed) {
        for (const auto& msg : state.addresses.at(address).queued) receipt(*msg);
    }
    for (auto it = state.inflight.begin(); it != state.inflight.end();) {
        if (removed.contains(it->second->address)) {
            receipt(*it->second);
            it = state.inflight.erase(it);
        } else ++it;
    }
    for (const auto& address : removed) state.addresses.erase(address);
    return Result<std::vector<Receipt>>::success(std::move(receipts));
}
}
