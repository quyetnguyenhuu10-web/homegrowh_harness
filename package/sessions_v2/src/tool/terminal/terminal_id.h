#pragma once

#include <string>

namespace sessions_v2::detail
{
// One independent native operation: generate an unpredictable terminal
// identifier. The registry owns uniqueness and command lifecycle.
std::string create_terminal_id();
} // namespace sessions_v2::detail
