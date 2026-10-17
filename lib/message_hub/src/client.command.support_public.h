#pragma once
#include "client_state.shared_leaf.h"
#include "error.shared_leaf.h"
namespace message_hub::detail {
Result<Frame> client_command(ClientState& state, Frame frame);
}
