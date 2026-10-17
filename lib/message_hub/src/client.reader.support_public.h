#pragma once
#include "client_state.shared_leaf.h"
namespace message_hub::detail {
void client_read_loop(ClientState& state);
}
