#include <computer_use_v2>
#include <computer_use_v2_resident.contract.h>
#include "session_state.h"

namespace computer_use_v2
{
Result<nlohmann::json> register_session() { return detail::register_session_state(); }

Result<nlohmann::json> cancel_session() { return detail::cancel_session_state(); }

namespace detail
{
void enter_resident_session_mode() { enter_resident_mode(); }
} // namespace detail
} // namespace computer_use_v2
