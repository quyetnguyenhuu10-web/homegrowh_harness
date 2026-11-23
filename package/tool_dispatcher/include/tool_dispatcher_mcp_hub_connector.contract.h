#pragma once

#include <message_hub/message_hub.h>
#include <memory>
#include <string>

namespace tool_dispatcher::native
{
// The owning native Session Public composition supplies this process-local
// capability once. MCP framing and timeout policy never construct another
// owner's Hub client by themselves.
using McpHubConnector = message_hub::Result<std::unique_ptr<message_hub::Client>> (*)(const std::string&);
}
