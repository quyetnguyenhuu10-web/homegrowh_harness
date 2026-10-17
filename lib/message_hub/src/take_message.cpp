#include "take_message.h"
namespace message_hub::detail {
std::shared_ptr<Pending> take_message(HubState& state, std::size_t worker) {
    std::lock_guard guard(state.mutex);
    auto& ready = state.workers[worker]->ready;
    if (ready.empty()) return {};
    std::size_t in_flight = 0;
    for (const auto& [id, pending] : state.inflight) {
        if (pending->worker == worker) ++in_flight;
    }
    if (in_flight >= state.config.max_inflight_per_worker) return {};
    const auto address = std::move(ready.front());
    ready.pop_front();
    auto registration = state.addresses.find(address);
    if (registration == state.addresses.end()) return {};
    auto& r = registration->second;
    if (r.queued.empty()) { r.scheduled = false; return {}; }
    auto msg = std::move(r.queued.front());
    r.queued.pop_front();
    if (r.queued.empty()) r.scheduled = false;
    else ready.push_back(address);
    // Register before writing: ACK on another reader cannot race ahead of IN_FLIGHT.
    state.inflight.emplace(msg->id, msg);
    return msg;
}
}
