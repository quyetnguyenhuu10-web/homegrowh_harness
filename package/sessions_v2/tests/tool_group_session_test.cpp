#include "event_port_fixture.h"
#include <session_v2>
#include <session_request.contract.h>
#include <context/fixed_context_estimate.h>
#include <context/should_compact.h>
#include <context/checked_add.h>
#include <context/model_history_fingerprint.h>
#include <context/tool_result_projection.h>
#include <event_port>
#include <error/error.shared_leaf.h>
#include <model_protocol>

#include <atomic>
#include <fstream>
#include <iostream>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace
{
using nlohmann::json;
std::mutex observed_mutex;
std::vector<json> observed_definitions;
std::vector<json> observed_currents;
std::vector<std::string> observed_contexts;
std::atomic<unsigned> requests{0};

void require(bool condition, const char* message)
{
    if (!condition)
        throw std::runtime_error(message);
}
json load(const char* path)
{
    std::ifstream file(path);
    if (!file)
        throw std::runtime_error("Test definitions cannot be read");
    return json::parse(file);
}
bool contains(const json& defs, const char* name)
{
    for (const auto& entry : defs)
        if (entry.at("function").at("name") == name)
            return true;
    return false;
}
void emit(sessions_v2::EventSink sink, std::string payload)
{
    auto result = sink.on_event(sink.context, std::move(payload));
    require(!result.error, "Provider event could not be emitted");
}
} // namespace

// Deterministic offline provider. Verify what Session passes on every Request,
// including tool definitions and ordinary tool-result messages.
namespace sessions_v2
{
CompactionResult fixture_compact_history(const std::string&, TransportProvider, const std::string&,
                                 const std::string&, std::string_view, const json&, EventSink, const json&,
                                 const json&, std::string_view)
{
    throw std::runtime_error("Unexpected compaction");
}

CompactionResult fixture_request(const std::string&, TransportProvider, const std::string&, const std::string&,
                         std::string_view, std::string_view context, const json& current,
                         const json& definitions, bool, const json& history, EventSink sink, EventSink,
                         CompactionResponse*, const std::function<void(const json&)>& on_messages,
                         const json&, const json&, const std::filesystem::path&, bool, std::string_view, bool,
                         detail::RequestDispatch*)
{
    const auto index = requests.fetch_add(1);
    {
        std::lock_guard lock(observed_mutex);
        observed_definitions.push_back(definitions);
        observed_currents.push_back(current);
        observed_contexts.emplace_back(context);
    }
    if (on_messages)
    {
        json request_messages = history;
        for (const auto& message : current.at("messages"))
            request_messages.push_back(message);
        on_messages(request_messages);
    }
    if (index < 2)
    {
        const auto event =
            json{{"choices",
                  json::array(
                      {{{"index", 0},
                        {"delta",
                         {{"tool_calls",
                           json::array(
                               {{{"index", 0},
                                 {"id", std::string("call-") + std::to_string(index)},
                                 {"type", "function"},
                                 {"function",
                                  {{"name", "ToolCatalog"},
                                   {"arguments",
                                    index == 0 ? R"({"action":"native","group":"computer_use"})"
                                               : R"({"action":"native","group":"extension"})"}}}}})}}}}})}};
        emit(sink, event.dump());
    }
    else
        emit(sink, R"({"choices":[{"index":0,"delta":{"content":"finished"}}]})");
    const auto done = sink.on_finished(sink.context);
    require(!done.error, "Provider did not finish");
    return {json::array(), {{"context", 180}}};
}
} // namespace sessions_v2


// The native Session owns one deterministic provider port per instance.
// Tests never replace globally linked production Request implementations.
static sessions_v2::SessionConfig withFixtureRequest(sessions_v2::SessionConfig value)
{
    value.request_runner = &sessions_v2::fixture_request;
    return value;
}

int main()
{
    try
    {
        using namespace sessions_v2;
        auto registration = sessions_v2::detail::checked_port(test_event_port(), event_port::Register{"sessions_v2", {}});
        std::exception_ptr event_failure;
        std::vector<event_port::EventPtr> events;
        std::jthread reader(
            [&]
            {
                try
                {
                    for (;;)
                    {
                        auto event = event_port::port(event_port::Read{registration});
                        if (event.error)
                        {
                            if (event.error->type == "registration_closed")
                                break;
                            throw std::runtime_error(event.error->message);
                        }
                        events.push_back(std::move(*event.value));
                    }
                }
                catch (...)
                {
                    event_failure = std::current_exception();
                }
            });

        SessionConfig config;
        config.credential_signature = "offline";
        config.model_id = "offline";
        config.endpoint = "https://api.openai.com/v1/chat/completions";
        config.workspace_path = std::filesystem::temp_directory_path();
        config.runtime_path = HH_NATIVE_RUNTIME_CONFIG;
        config.context_limit = 128000;
        config.compact_threshold = 100000;
        config.context_prompt = "trusted-fixed";
        config.history = json::array();
        config.session_current = {{"messages", json::array({{{"role", "user"}, {"content", "fixture"}}})}};
        config.tool_definitions = load(HH_BOOTSTRAP_TOOL_SCHEMA);
        // All native groups are available without ToolCatalog; these Requests test
        // optional schema lookup, not activation.
        config.tool_groups = {{"standard", load(HH_STANDARD_TOOL_SCHEMA)},
                              {"computer_use", load(HH_COMPUTER_TOOL_SCHEMA)},
                              {"extension", load(HH_EXTENSION_TOOL_SCHEMA)}};
        config.request_protocol = {
            {"request", {{"endpoint", "chat_completions"}}},
            {"history_rules", json::object()},
            {"usage_rules", json::object()},
            {"tool_result_rules", {{"rules", json::array()}, {"remove_fields", json::array()}}}};

        auto next_config = config;
        auto session = register_session(withFixtureRequest(std::move(config)));
        std::vector<std::uint64_t> declared_usage;
        for (unsigned step = 0; step != 3; ++step)
        {
            auto stage = declare_request(session);
            declared_usage.push_back(stage.context_usage());
            const auto turn = start_request(session, std::move(stage));
            if (step == 1)
            {
                // A correction belongs to this SAME Session: there is no new
                // register_session or tool-catalog bootstrap on its next Request.
                const auto queued = enqueue_user_message(session, "correction-1", "Correction while working");
                require(queued.at("status") == "queued",
                        "Intervention was not accepted by the existing Session");
            }
            auto status = wait_request(session);
            require(status.turn_id == turn, "Incorrect turn ID");
            if (step < 2)
            {
                require(status.next_tool.has_value(), "LoadTool call missing");
                approve_tool(session, turn, 0);
            }
            else
                require(!status.next_tool.has_value(), "Unexpected tool call");
            while (!status.model_finished)
                status = wait_request(session);
            complete_request(session, turn);
        }
        require(session.finished(), "Session did not finish");
        (void)close_session(std::move(session));
        auto close = event_port::port(event_port::Close{registration});
        reader.join();
        require(!close.error && !event_failure, "Failed to read Session events");
        require(requests == 3 && observed_definitions.size() == 3, "Incorrect request count");
        require(observed_definitions[0].size() == 2 && contains(observed_definitions[0], "ToolCatalog") &&
                    contains(observed_definitions[0], "Execute") &&
                    !contains(observed_definitions[0], "read"),
                "First request must expose only ToolCatalog and Execute");
        require(observed_definitions[1] == observed_definitions[0] &&
                    observed_definitions[2] == observed_definitions[0],
                "Loading optional groups must not mutate provider tool definitions");
        for (unsigned step = 0; step < 2; ++step)
        {
            const auto& current = observed_definitions[step];
            for (const auto& definition : current)
            {
                if (definition.at("function").at("name") != "ToolCatalog")
                    continue;
                const auto& choices =
                    definition.at("function").at("parameters").at("properties").at("action").at("enum");
                require(choices == json::array({"list_native", "list_mcp", "native", "mcp"}),
                        "ToolCatalog must keep its fixed schema across requests");
            }
        }
        const auto previous = observed_currents[1].at("messages").dump();
        const auto after = observed_currents[2].at("messages").dump();
        require(previous.find("available") != std::string::npos &&
                    after.find("available") != std::string::npos,
                "Provider request must contain the correlated schema lookup statuses");
        require(previous.find("ComputerScanWindows") != std::string::npos &&
                    after.find("ExtensionDeploy") != std::string::npos,
                "ToolCatalog results must include complete group definitions");
        for (unsigned step = 1; step < 3; ++step)
        {
            const auto text = observed_currents[step].at("messages").at(1).at("content").get<std::string>();
            const std::string marker = "ToolCatalog\nFull result and tool schemas (JSON):\n";
            require(text.starts_with(marker), "ToolCatalog result is not readable model text");
            const auto value = json::parse(text.substr(marker.size()));
            require(value.at("definitions").is_array() && !value.at("definitions").empty() &&
                        value.at("definitions").at(0).at("function").contains("parameters"),
                    "ToolCatalog text must include full JSON function schemas");
        }
        for (unsigned step = 1; step < 3; ++step)
        {
            // Under normal low-context usage (no compaction), next provider
            // request must receive the full matching function_call/output
            // pair, not merely a status string with no correlation ID.
            const auto& messages = observed_currents[step].at("messages");
            const std::string id = "call-" + std::to_string(step - 1);
            require(messages.size() == (step == 2 ? 3 : 2) && messages.at(0).at("role") == "assistant" &&
                        messages.at(0).at("tool_calls").at(0).at("id") == id &&
                        messages.at(1).at("role") == "tool" && messages.at(1).at("tool_call_id") == id,
                    "Low-context LoadTool request lost call/result pairing");
        }
        require(observed_currents[2].at("messages").at(2) ==
                    json{{"role", "user"}, {"content", "Correction while working"}},
                "A queued correction was not appended to the same Session's next Request");
        require(observed_contexts.size() == 3, "Missing provider contexts");
        for (unsigned step = 0; step != 3; ++step)
        {
            require(observed_contexts[step] == "trusted-fixed", "Provider context prompt was modified");
            require(observed_currents[step].dump().find("runtime_state") == std::string::npos,
                    "Removed runtime state leaked into history");
        }
        unsigned emitted_calls = 0;
        unsigned emitted_results = 0;
        for (const auto& event : events)
        {
            if (event->type == "tool_call")
            {
                const std::string id = "call-" + std::to_string(emitted_calls++);
                require(event->data.at("call_id") == id, "Tool call event lost provider-supplied identity");
            }
            if (event->type == "tool_result")
            {
                const std::string id = "call-" + std::to_string(emitted_results++);
                require(event->data.at("call_id") == id && event->data.at("result").at("tool_call_id") == id,
                        "Tool result event lost provider-supplied identity");
            }
        }
        require(emitted_calls == 2 && emitted_results == 2,
                "Session did not emit exactly one result per manager call");
        require(previous.find("parameters") != std::string::npos &&
                    after.find("parameters") != std::string::npos,
                "ToolCatalog results must expose complete original tool schemas");
        const auto first_expected =
            model_protocol::context_usage::estimate(json::array()) +
            sessions_v2::detail::fixed_context_estimate(observed_definitions[0], observed_contexts[0]) +
            model_protocol::context_usage::estimate(observed_currents[0]);
        require(declared_usage[0] == first_expected,
                "Initial Request must estimate prior history and fixed context");
        // Each later Request must begin from the exact provider usage (180),
        // then estimate ONLY locally added tool results / queued user inputs.
        // The model's assistant/tool-call output is already in provider usage.
        for (unsigned step = 1; step != 3; ++step)
        {
            json new_local_messages = json::array();
            for (const auto& message : observed_currents[step].at("messages"))
                if (message.at("role") == "tool" || message.at("role") == "user")
                    new_local_messages.push_back(message);
            const auto expected = std::uint64_t{180} + model_protocol::context_usage::estimate(
                                                           json{{"messages", new_local_messages}});
            require(declared_usage[step] == expected,
                    "Next Request must use exact provider usage plus only new local messages");
        }
        unsigned exact_tool_checkpoints = 0;
        for (const auto& event : events)
        {
            if (event->type != "context_usage")
                continue;
            const auto& payload = event->data;
            if (payload.at("tools_completed").get<std::uint64_t>() == 0)
                continue;
            require(payload.at("checkpoint_exact") == true && payload.at("checkpoint") == 180,
                    "Tool result must not rebase provider checkpoint to re-estimated history");
            ++exact_tool_checkpoints;
        }
        require(exact_tool_checkpoints >= 2,
                "Missing exact provider usage checkpoint after successful tools");
        // Recorded 2026-11-04 boundary: a whole-history re-estimate of
        // 696731 was NOT provider usage. The actual request usage was 477400
        // and its new tool-result delta was 7724, so compaction is premature.
        require(
            !sessions_v2::detail::should_compact(sessions_v2::detail::checked_add(477400, 7724), 697600) &&
                sessions_v2::detail::should_compact(sessions_v2::detail::checked_add(477400, 220201), 697600),
            "Compaction must compare exact provider usage plus incremental estimate");
        // Cross-Session: exact last provider usage includes fixed prompt,
        // history, tool schemas and output. A newly registered Session may
        // estimate only the fresh current input, never old history again.
        // The DB stores the ORIGINAL tool JSON. The completed native Session
        // stores only the modelText projection. A raw vs projected deep-equal
        // comparison is WRONG and would force an estimate every new Session.
        const json tool_rules =
            load((std::filesystem::path(HH_NATIVE_RUNTIME_CONFIG).parent_path() / "tool_results.json")
                     .string()
                     .c_str());
        const json tool_call = {{"id", "call-modelText"},
                                {"type", "function"},
                                {"function", {{"name", "Execute"}, {"arguments", "{}"}}}};
        const json raw_tool = {{"role", "tool"},
                               {"tool_call_id", "call-modelText"},
                               {"content", json{{"modelText", "concise model output"},
                                                {"results", json::array()},
                                                {"debug", "huge original payload"}}
                                               .dump()}};
        const json raw_history = json::array({
            {{"role", "user"}, {"content", "old user input"}},
            {{"role", "assistant"}, {"tool_calls", json::array({tool_call})}},
            raw_tool,
        });
        auto projected_history = raw_history;
        sessions_v2::detail::project_tool_messages_for_model(projected_history, tool_rules);
        require(projected_history.at(2).at("content") == "concise model output" &&
                    projected_history != raw_history,
                "Test fixture must distinguish raw tool result from modelText");
        const auto prior_fingerprint =
            sessions_v2::detail::model_history_fingerprint(projected_history, projected_history.size());
        next_config.previous_request_context_usage = 477400;
        next_config.previous_history_message_count = projected_history.size();
        next_config.previous_history_fingerprint = prior_fingerprint;
        next_config.context_limit = 872000;
        next_config.compact_threshold = 697600;
        next_config.request_protocol["tool_result_rules"] = tool_rules;
        next_config.history = raw_history;
        next_config.history.push_back({{"role", "assistant"}, {"content", "final reply"}});
        next_config.session_current = {
            {"messages", json::array({{{"role", "user"}, {"content", "new user input"}}})}};
        const auto next_estimate = model_protocol::context_usage::estimate(next_config.session_current);
        auto changed_original = next_config;
        auto mismatch_config = next_config;
        changed_original.history.at(2)["content"] = json{{"modelText", "concise model output"},
                                                         {"results", json::array()},
                                                         {"debug", "different raw debug text"}}
                                                        .dump();
        auto resumed = register_session(withFixtureRequest(std::move(next_config)));
        auto next_stage = declare_request(resumed);
        require(next_stage.context_usage() == 477400 + next_estimate && !next_stage.compact(),
                "New Session must compare projected modelText and reuse exact provider usage");
        auto still_matching = register_session(withFixtureRequest(std::move(changed_original)));
        require(declare_request(still_matching).context_usage() == 477400 + next_estimate,
                "Raw tool diagnostics must not invalidate an unchanged modelText prefix");
        auto changed_for_model = raw_history;
        changed_for_model.at(2)["content"] =
            json{{"modelText", "different MODEL output"}, {"results", json::array()}}.dump();
        mismatch_config.history = changed_for_model;
        mismatch_config.history.push_back({{"role", "assistant"}, {"content", "final reply"}});
        auto incompatible = register_session(withFixtureRequest(std::move(mismatch_config)));
        require(declare_request(incompatible).context_usage() != 477400 + next_estimate,
                "Changed model-facing tool output must reject exact checkpoint and re-estimate");
        require(sessions_v2::detail::fixed_context_estimate(observed_definitions[0], "") ==
                        sessions_v2::detail::fixed_context_estimate(observed_definitions[1], "") &&
                    sessions_v2::detail::fixed_context_estimate(observed_definitions[1], "") ==
                        sessions_v2::detail::fixed_context_estimate(observed_definitions[2], ""),
                "Loading optional tools must not change the provider fixed schema estimate");
        std::cout << "Live Session fixed manager schemas and inline tool definitions PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
