#include "session_internal.h"
#include "streaming_turn.h"
#include <tool/terminal/unsandboxed_request.h>
#include <error/error.shared_leaf.h>
#include <set>
#include <algorithm>

namespace sessions_v2
{
void grant_terminal_unsandboxed(Session& session, std::uint64_t turn_id, std::uint64_t tool_index,
                                const std::vector<std::uint64_t>& child_indices)
{
    if (!session.data_)
        throw std::logic_error("session is closed");
    auto& data = *session.data_;
    detail::require_not_cancelled(data, "grant_terminal_unsandboxed");
    if (data.state.load() != SessionState::streaming || !data.streaming_turn)
        throw ErrorException(Error{"sessions_v2",
                                   "grant_terminal_unsandboxed",
                                   "state_error",
                                   "Terminal grant requires a streaming request",
                                   {},
                                   {}});
    auto ready_call = data.streaming_turn->ready_for_terminal_grant(turn_id, tool_index);
    const auto wanted = detail::terminal_unsandboxed_request(ready_call);
    const std::set<std::uint64_t> requested(child_indices.begin(), child_indices.end());
    if (!wanted.requested || child_indices.size() != requested.size() ||
        (wanted.direct && !requested.empty()) ||
        (!wanted.direct &&
         (requested.empty() || !std::includes(wanted.child_indices.begin(), wanted.child_indices.end(),
                                              requested.begin(), requested.end()))))
        throw ErrorException(Error{"sessions_v2",
                                   "grant_terminal_unsandboxed",
                                   "permission_denied",
                                   "Grant must match sandbox:false TerminalRun child targets",
                                   {{{"turn_id", turn_id}, {"tool_index", tool_index}}},
                                   {}});
    const auto key = std::make_pair(turn_id, tool_index);
    if (!data.terminal_unsandboxed_grants
             .emplace(key, detail::SessionData::TerminalUnsandboxedGrant{std::move(ready_call), requested})
             .second)
        throw ErrorException(Error{"sessions_v2",
                                   "grant_terminal_unsandboxed",
                                   "state_error",
                                   "Terminal unsandboxed grant already exists",
                                   {},
                                   {}});
}
} // namespace sessions_v2
