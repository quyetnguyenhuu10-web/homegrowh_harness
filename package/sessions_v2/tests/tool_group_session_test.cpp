#include <session_v2>
#include <request/request.h>
#include <context/context.h>
#include <event_port>
#include <error/event_port.h>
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
    const std::vector<std::string> runtime_contexts{
        "<runtime_state>" + std::string(2048, 'x') + "</runtime_state>",
        "<runtime_state>todos changed</runtime_state>", ""};
    std::atomic<unsigned> requests{0};

    void require(bool condition, const char* message)
    {
        if (!condition) throw std::runtime_error(message);
    }
    json load(const char* path)
    {
        std::ifstream file(path);
        if (!file) throw std::runtime_error("Test definitions cannot be read");
        return json::parse(file);
    }
    bool contains(const json& defs, const char* name)
    {
        for (const auto& entry : defs)
            if (entry.at("function").at("name") == name) return true;
        return false;
    }
    void emit(sessions_v2::EventSink sink, std::string payload)
    {
        auto result = sink.on_event(sink.context, std::move(payload));
        require(!result.error, "Provider event could not be emitted");
    }
}

// Deterministic offline provider. Verify what Session passes on every Request,
// including tool definitions and ordinary tool-result messages.
namespace sessions_v2
{
    CompactionResult compact_history(
        const std::string&, TransportProvider, const std::string&, const std::string&,
        std::string_view, const json&, EventSink, const json&, const json&)
    {
        throw std::runtime_error("Unexpected compaction");
    }

    CompactionResult request(
        const std::string&, TransportProvider, const std::string&, const std::string&,
        std::string_view, std::string_view context, const json& current, const json& definitions,
        bool, const json&, EventSink sink, EventSink, CompactionResponse*,
        const std::function<void(const json&)>& on_messages,
        const json&, const json&, const std::filesystem::path&, bool)
    {
        const auto index = requests.fetch_add(1);
        {
            std::lock_guard lock(observed_mutex);
            observed_definitions.push_back(definitions);
            observed_currents.push_back(current);
            observed_contexts.emplace_back(context);
        }
        if (on_messages)
            on_messages(json::array({{{"role", "user"}, {"content", "fixture"}}}));
        if (index < 2)
        {
            const auto event = json{{"choices", json::array({
                {{"index", 0}, {"delta", {{"tool_calls", json::array({
                    {{"index", 0}, {"id", std::string("call-") + std::to_string(index)},
                     {"type", "function"}, {"function", {{"name", "LoadTool"},
                         {"arguments", R"({"group":"standard"})"}}}}
                })}}}}
            })}};
            emit(sink, event.dump());
        }
        else
            emit(sink, R"({"choices":[{"index":0,"delta":{"content":"finished"}}]})");
        const auto done = sink.on_finished(sink.context);
        require(!done.error, "Provider did not finish");
        return {json::array(), {{"context", 180}}};
    }
}

int main()
{
    try
    {
        using namespace sessions_v2;
        auto registration = sessions_v2::detail::checked_port(
            event_port::Register{"sessions_v2", {}});
        std::exception_ptr event_failure;
        std::vector<event_port::EventPtr> events;
        std::jthread reader([&]
        {
            try
            {
                for (;;)
                {
                    auto event = event_port::port(event_port::Read{registration});
                    if (event.error)
                    {
                        if (event.error->type == "registration_closed") break;
                        throw std::runtime_error(event.error->message);
                    }
                    events.push_back(std::move(*event.value));
                }
            }
            catch (...) { event_failure = std::current_exception(); }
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
        config.session_current = {{"messages", json::array({
            {{"role", "user"}, {"content", "fixture"}}})}};
        config.tool_definitions = load(HH_BOOTSTRAP_TOOL_SCHEMA);
        config.tool_groups = {{"standard", load(HH_STANDARD_TOOL_SCHEMA)}};
        config.request_protocol = {
            {"request", {{"endpoint", "chat_completions"}}},
            {"history_rules", json::object()},
            {"usage_rules", json::object()},
            {"tool_result_rules", {{"rules", json::array()}, {"remove_fields", json::array()}}}
        };

        auto session = register_session(std::move(config));
        std::vector<std::uint64_t> declared_usage;
        for (unsigned step = 0; step != 3; ++step)
        {
            set_runtime_context(session, runtime_contexts[step]);
            auto stage = declare_request(session);
            bool rejected = false;
            try { set_runtime_context(session, "must-not-mutate"); }
            catch (const ErrorException& failure) { rejected = failure.error().type == "state_error"; }
            require(rejected, "Declared runtime snapshot was mutable");
            declared_usage.push_back(stage.context_usage());
            const auto turn = start_request(session, std::move(stage));
            auto status = wait_request(session);
            require(status.turn_id == turn, "Incorrect turn ID");
            if (step < 2)
            {
                require(status.next_tool.has_value(), "LoadTool call missing");
                approve_tool(session, turn, 0);
            }
            else require(!status.next_tool.has_value(), "Unexpected tool call");
            while (!status.model_finished) status = wait_request(session);
            complete_request(session, turn);
        }
        require(session.finished(), "Session did not finish");
        (void)close_session(std::move(session));
        auto close = event_port::port(event_port::Close{registration});
        reader.join();
        require(!close.error && !event_failure, "Failed to read Session events");
        require(requests == 3 && observed_definitions.size() == 3, "Incorrect request count");
        require(contains(observed_definitions[0], "LoadTool")
            && !contains(observed_definitions[0], "UnloadTool")
            && !contains(observed_definitions[0], "read"), "First request exposed standard tools");
        require(contains(observed_definitions[1], "read")
            && !contains(observed_definitions[1], "UnloadTool"),
            "Request with load result did not expose standard tools");
        require(contains(observed_definitions[2], "read")
            && contains(observed_definitions[2], "LoadTool"),
            "Repeated LoadTool unexpectedly deactivated standard tools");
        const auto previous = observed_currents[1].at("messages").dump();
        const auto after = observed_currents[2].at("messages").dump();
        require(previous.find("loaded") != std::string::npos
            && after.find("already_loaded") != std::string::npos,
            "Provider request must contain the correlated load statuses");
        for (unsigned step = 1; step < 3; ++step)
        {
            // Under normal low-context usage (no compaction), next provider
            // request must receive the full matching function_call/output
            // pair, not merely a status string with no correlation ID.
            const auto& messages = observed_currents[step].at("messages");
            const std::string id = "call-" + std::to_string(step - 1);
            require(messages.size() == 2
                && messages.at(0).at("role") == "assistant"
                && messages.at(0).at("tool_calls").at(0).at("id") == id
                && messages.at(1).at("role") == "tool"
                && messages.at(1).at("tool_call_id") == id,
                "Low-context LoadTool request lost call/result pairing");
        }
        require(observed_contexts.size() == 3, "Missing provider runtime contexts");
        for (unsigned step = 0; step != 3; ++step) {
            const auto expected = runtime_contexts[step].empty() ? std::string("trusted-fixed")
                : std::string("trusted-fixed\n\n") + runtime_contexts[step];
            require(observed_contexts[step] == expected, "Provider did not receive its immutable runtime snapshot");
            require(observed_currents[step].dump().find("runtime_state") == std::string::npos,
                "Runtime context leaked into compactable history");
        }
        unsigned emitted_calls = 0;
        unsigned emitted_results = 0;
        for (const auto& event : events)
        {
            if (event->type == "tool_call")
            {
                const std::string id = "call-" + std::to_string(emitted_calls++);
                require(event->data.at("call_id") == id,
                    "Tool call event lost provider-supplied identity");
            }
            if (event->type == "tool_result")
            {
                const std::string id = "call-" + std::to_string(emitted_results++);
                require(event->data.at("call_id") == id
                    && event->data.at("result").at("tool_call_id") == id,
                    "Tool result event lost provider-supplied identity");
            }
        }
        require(emitted_calls == 2 && emitted_results == 2,
            "Session did not emit exactly one result per manager call");
        require(previous.find("parameters") == std::string::npos
            && after.find("parameters") == std::string::npos,
            "Tool results must not contain the tool schema");
        const auto fixture_history = json::array({
            {{"role", "user"}, {"content", "fixture"}}});
        for (unsigned step = 0; step != 3; ++step)
        {
            const auto history = step == 0 ? json::array() : fixture_history;
            const auto expected = model_protocol::context_usage::estimate(history)
                + sessions_v2::detail::fixed_context_estimate(observed_definitions[step], observed_contexts[step])
                + model_protocol::context_usage::estimate(observed_currents[step]);
            require(declared_usage[step] == expected,
                "declare_request usage must estimate the active tool definitions on this provider request");
        }
        require(sessions_v2::detail::fixed_context_estimate(observed_definitions[1], "")
            > sessions_v2::detail::fixed_context_estimate(observed_definitions[0], ""),
            "LoadTool should increase model-visible schema token usage");
        require(sessions_v2::detail::fixed_context_estimate(observed_definitions[2], "")
            == sessions_v2::detail::fixed_context_estimate(observed_definitions[1], ""),
            "Repeated LoadTool must preserve model-visible schema token usage");
        std::cout << "Live Session LoadTool request boundaries PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
