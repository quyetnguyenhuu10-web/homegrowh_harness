#include "remote_tool_executor.h"

#include <utility>

namespace sessions_v2::detail
{
RemoteToolExecutor::RemoteToolExecutor(EventPortCapabilities port, const RuntimeRequirements& runtime,
                                       std::stop_token cancelled, std::string lane)
    : port_(port), runtime_(runtime), cancelled_(cancelled), lane_(std::move(lane))
{
}

} // namespace sessions_v2::detail
