#include "transport_handle.shared_leaf.h"

#include <utility>

namespace message_hub::detail
{
Transport::Transport(Native handle) : native(handle) {}
Transport::~Transport() { close_native(native); }

Listener::Listener(Native handle, std::string path) : native(handle), endpoint(std::move(path)) {}
Listener::~Listener() { close_native(native.load()); }
} // namespace message_hub::detail
