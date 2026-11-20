#pragma once

#include <string>

namespace sessions_v2::detail
{
// New opaque identity for one native processing loop. Never derived from
// user content, a Request stage counter, PID or wall clock.
std::string new_loop_id();
} // namespace sessions_v2::detail
