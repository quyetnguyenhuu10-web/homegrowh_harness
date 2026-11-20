#pragma once

// The resident executable is a separate owner from this library. Publish only
// its bootstrap hook declaration, without exposing private GUI session guards.
namespace computer_use_v2::detail
{
// Registration is process-local; it cannot enable another Session/worker.
void enter_resident_session_mode();
} // namespace computer_use_v2::detail
