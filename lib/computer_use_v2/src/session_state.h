#pragma once

#include <computer_use_v2>

#include <string_view>

namespace computer_use_v2::detail
{
    // Executable resident mode: registration is process-local. No other
    // Session/worker (even with the same Windows parent PID) can reuse it.
    void enter_resident_session_mode();
    // Private guard shared by every GUI Public API, including read-only APIs.
    // There is no global enable-all flag and no automatic registration.
    OperationResult require_active_session(std::string_view operation);
}
