#include "session_internal.h"
#include "streaming_turn.h"
#include <context/context.h>
#include <context/tool_result_projection.h>
#include <util/history.h>
#include <error/error.shared_leaf.h>
#include <error/event_port.h>
#include <event_port>
#include <model_protocol>
#include <tool/tool_groups.h>
#include <tool/mcp_catalog.h>
#include <util/native_response_replay.h>
#include <vector>

namespace sessions_v2
{
    namespace
    {
        detail::SessionData& require_streaming(detail::SessionData* data)
        {
            if (data == nullptr) throw std::logic_error("session is closed");
            detail::require_not_cancelled(*data, "streaming_control");
            detail::require_state(*data, SessionState::streaming);
            if (!data->streaming_turn) throw std::logic_error("session has no streaming request");
            return *data;
        }
        void fail(detail::SessionData& data)
        {
            detail::fail_session(data, std::current_exception());
            if (data.failure) detail::emit_session_failure(*data.failure);
        }
        template<class Check>
        auto control_check(detail::SessionData& data, Check&& check)
        {
            try { return check(); }
            catch (const ErrorException& exception)
            {
                const auto& error = exception.error();
                if (error.source != "sessions_v2" || error.operation != "tool_control" || error.type != "validation_error")
                    fail(data);
                throw;
            }
            catch (...) { fail(data); throw; }
        }

    }

    void complete_request(Session& session, std::uint64_t turn_id)
    {
        auto& data = require_streaming(session.data_.get());
        control_check(data, [&] { data.streaming_turn->require_complete(turn_id); });
        try
        {
            detail::require_not_cancelled(data, "complete_request");
            const bool has_tools = !data.streaming_turn->canonical_calls().empty();
            // A Send/Session may contain many provider Requests in its tool
            // loop. Keep the one Account Sandbox tool runtime alive between
            // Requests; finishing it here on every tool result used to spawn
            // a fresh account_sandbox_runner.exe for every model tool call.
            // The terminal registry has its own conversation-owned lifetime.
            // Normal EOF cleanup belongs only to the terminal Request that
            // finishes the Session; cancellation still stops the worker.
            if (!has_tools) data.tool_handler.finish_worker();
            detail::require_not_cancelled(data, "complete_request");
            auto turn = data.streaming_turn->take_result();
            data.last_usage = std::move(turn.request.usage);
            const bool groups_changed = data.pending_tool_groups && *data.pending_tool_groups != data.enabled_tool_groups;
            const bool mcp_changed = data.pending_mcp_tools && *data.pending_mcp_tools != data.mcp_tools;
            if (groups_changed || mcp_changed) {
                const auto& groups = data.pending_tool_groups ? *data.pending_tool_groups : data.enabled_tool_groups;
                auto definitions = detail::active_group_definitions(data.base_tool_definitions, data.tool_groups, groups);
                const auto& mcp = data.pending_mcp_tools ? *data.pending_mcp_tools : data.mcp_tools;
                for (const auto& definition : detail::mcp_definitions(mcp)) definitions.push_back(definition);
                const auto fixed = detail::fixed_context_estimate(definitions, data.runtime_context.empty()
                     ? data.context_prompt : data.context_prompt + "\n\n" + data.runtime_context);
                const auto checkpoint = detail::checked_add(model_protocol::context_usage::estimate(data.history), fixed);
                if (groups_changed) data.tool_handler.finish_worker();
                data.tool_definitions = std::move(definitions);
                data.enabled_tool_groups = groups;
                data.mcp_tools = mcp;
                data.fixed_context_estimate = fixed;
                data.usage_checkpoint = checkpoint;
            }
            data.pending_tool_groups.reset();
            data.pending_mcp_tools.reset();
            if (has_tools && turn.response_output.is_array() && !turn.response_output.empty())
            {
                data.session_current["messages"] = detail::native_response_replay(
                    turn.response_output, data.session_current.at("messages"));
            }
            // Only the Session executor mutates history, provider state and
            // current messages. Ingress holds the mailbox mutex briefly and
            // NEVER modifies a Request already sent to the provider.
            bool continue_session = has_tools;
            std::vector<std::string> applied_input_ids;
            {
                std::lock_guard lock(data.intervention_mutex);
                continue_session = continue_session || !data.pending_user_messages.empty();
                if (!has_tools)
                {
                    data.history = std::move(turn.request.messages);
                    if (continue_session)
                    {
                        // A regular final answer is not present in the
                        // request input. Preserve it before the intervening
                        // user message or the next Request loses context.
                        if (turn.response_output.is_array() && !turn.response_output.empty())
                            detail::append_messages(data.history, detail::native_response_replay(
                                turn.response_output, nlohmann::json::array()));
                        else if (!turn.response_content.empty())
                            data.history.push_back({{"role", "assistant"},
                                {"content", std::move(turn.response_content)}});
                        data.usage_checkpoint = detail::checked_add(
                            model_protocol::context_usage::estimate(data.history), data.fixed_context_estimate);
                    }
                    else data.usage_checkpoint = detail::exact_context_usage(data.last_usage);
                    detail::reset_current_messages(data.session_current);
                }
                auto& current = data.session_current.at("messages");
                for (const auto& [input_id, content] : data.pending_user_messages)
                {
                    current.push_back({{"role", "user"}, {"content", content}});
                    applied_input_ids.push_back(input_id);
                }
                data.pending_user_messages.clear();
                for (const auto& input_id : applied_input_ids)
                    data.applied_user_messages.emplace_back(input_id,
                        data.accepted_user_messages.at(input_id));
                if (!continue_session) data.intervention_accepting = false;
                // The state transition and mailbox drain are one critical
                // section. The ingress ACK can never race a final EOF and
                // confirm a message that has nowhere to be consumed.
                data.streaming_turn.reset();
                detail::commit_stage(data,
                    continue_session ? SessionState::request : SessionState::finished);
            }
            for (const auto& input_id : applied_input_ids)
            {
                event_port::References references;
                references.emplace_back(std::string("input_id"), std::string(input_id));
                detail::checked_port(event_port::Emit{
                    "sessions_v2", event_port::Level::info, "user_message_applied",
                    std::move(references),
                    {{"input_id", input_id}, {"after_turn_id", turn_id}}
                });
            }
            if (!continue_session)
            {
                detail::checked_port(event_port::Emit{
                    "sessions_v2",
                    event_port::Level::info,
                    "session_finished",
                    {},
                    {{"turn_id", turn_id}}
                });
            }
        }
        catch (...) { fail(data); throw; }
    }}
