#pragma once
#include "hub_state.shared_leaf.h"
#include "error.shared_leaf.h"
namespace message_hub::detail {
struct Enqueued { std::string id; std::size_t worker; std::optional<Receipt> accepted; };
Result<Enqueued> enqueue_message(HubState& state, const std::shared_ptr<Transport>& sender,
                                  const std::string& address, std::span<const std::uint8_t> payload,
                                  const std::string& reply_address);
}
