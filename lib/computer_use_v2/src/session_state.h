#pragma once

#include <computer_use_v2>
#include <string_view>

namespace computer_use_v2::detail
{
// One native state owner backs registration, cancellation and every GUI guard.
// Resident mode is process-local; the file-backed mode retains its parent PID
// and creation-time identity. No cursor/input/overlay operation lives here.
Result<nlohmann::json> register_session_state();
Result<nlohmann::json> cancel_session_state();
void enter_resident_mode();
OperationResult require_active_session(std::string_view operation);
} // namespace computer_use_v2::detail
