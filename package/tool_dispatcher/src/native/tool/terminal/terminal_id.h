#pragma once

#include <string>

namespace tool_dispatcher::native
{
// One independent native operation: generate an unpredictable terminal
// identifier. The registry owns uniqueness and command lifecycle.
std::string create_terminal_id();
} // namespace tool_dispatcher::native
