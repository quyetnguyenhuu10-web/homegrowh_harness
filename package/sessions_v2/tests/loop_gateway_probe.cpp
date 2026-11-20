#include "event_port_fixture.h"
// Native Session + real HTTP/SSE. Upstream model and credential resolution are
// explicit TEST-ONLY fixtures; production secrets/Session code has no fallback.
// No Chat Workspace involvement and no access to production credentials.
#include <session_v2>
#include <event_port>
#include <error/error.shared_leaf.h>

#include <algorithm>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <mutex>
#include <stdexcept>
#include <thread>
#include <vector>

namespace
{
std::string fixture_signature;
std::string fixture_key;
} // namespace

// Link-time fixture at one public credential boundary, like the existing
// Session tests' provider fixtures. Never compiled into production runtime.
namespace secrets
{
SecureSecretResult resolve_secure(const std::string& signature)
{
    if (signature != fixture_signature || fixture_key.empty())
        return SecureSecretResult::failure(Error{"loop_gateway_fixture",
                                                 "resolve_secure",
                                                 "validation_error",
                                                 "Unknown fixture credential",
                                                 {},
                                                 {}});
    auto copy = fixture_key;
    return secure_string_from(copy);
}
} // namespace secrets

namespace
{
using json = nlohmann::json;
void require(bool ok, const char* message)
{
    if (!ok)
        throw std::runtime_error(message);
}
json load(const std::filesystem::path& file)
{
    std::ifstream input(file);
    require(bool(input), "Cannot read native fixture configuration");
    return json::parse(input);
}

json run(const json& command)
{
    using namespace sessions_v2;
    const std::filesystem::path root = HH_LOOP_TEST_ROOT;
    const auto credential = command.at("credential_signature").get<std::string>();
    fixture_signature = credential;
    fixture_key = command.at("key").get<std::string>();
    struct Credential
    {
        ~Credential()
        {
            std::fill(fixture_key.begin(), fixture_key.end(), '\0');
            fixture_key.clear();
            fixture_signature.clear();
        }
    } owned;
    auto registration = detail::checked_port(test_event_port(), event_port::Register{"sessions_v2", {}});
    auto provider_registration = detail::checked_port(test_event_port(), event_port::Register{"provider", {}});
    std::vector<std::string> provider_loops;
    std::exception_ptr provider_error;
    std::jthread provider_reader(
        [&]
        {
            try
            {
                for (;;)
                {
                    auto event = event_port::port(event_port::Read{provider_registration});
                    if (event.error)
                    {
                        if (event.error->type == "registration_closed")
                            return;
                        throw std::runtime_error(event.error->message);
                    }
                    if ((*event.value)->type == "loop_probe_done")
                        return;
                    for (const auto& reference : (*event.value)->references)
                        if (reference.type == "loop_id")
                            provider_loops.push_back(reference.value);
                }
            }
            catch (...)
            {
                provider_error = std::current_exception();
            }
        });
    std::vector<json> observed;
    std::exception_ptr reader_error;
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
                            return;
                        throw std::runtime_error(event.error->message);
                    }
                    const auto& value = **event.value;
                    if (value.type == "loop_probe_done")
                        return;
                    if (value.type == "request_start" || value.type == "request_finished" ||
                        value.type == "session_finished" || value.type == "request_failed" ||
                        value.type == "user_message_request_accepted")
                        observed.push_back({{"type", value.type}, {"data", value.data}});
                }
            }
            catch (...)
            {
                reader_error = std::current_exception();
            }
        });
    try
    {
        const auto registry = load(root / "configs/model_protocol.json");
        auto protocol = registry.at("protocols").at("mock_responses");
        protocol["history_rules"] = load(root / "lib/model_protocol/src/history/openai.json");
        protocol["usage_rules"] = load(root / "lib/model_protocol/src/context_usage/openai.json");
        protocol["tool_result_rules"] = load(root / "configs/tool_results.json");
        SessionConfig config;
        config.credential_signature = credential;
        config.model_id = command.value("model_id", "codex/gpt-5.6-luna");
        config.transcript = command.value("transcript", true);
        config.request_options = {{"reasoning", {{"effort", "high"}}}};
        config.endpoint = command.at("endpoint").get<std::string>();
        config.conversation_id = command.at("conversation_id").get<std::string>();
        config.terminal_owner_id = config.conversation_id;
        config.workspace_path = root;
        config.runtime_path = root / "configs/runtimev2.toml";
        config.context_limit = 128000;
        config.compact_threshold = command.value("tools", false) ? 1 : 100000;
        config.context_prompt = "Stable native loop test instructions";
        config.compaction_prompt = "HH_LOOP_TEST_COMPACT: summarize the history";
        config.session_current = {
            {"messages", json::array({{{"role", "user"}, {"content", "Identical user input"}}})}};
        config.request_protocol = std::move(protocol);
        config.tool_definitions = load(root / "package/tools/src/tool_definitions.json");
        config.tool_groups = {{"extension", load(root / "package/tools/src/tool_groups/extension.json")}};
        auto session = register_session(std::move(config));
        unsigned count = 0;
        while (!session.finished())
        {
            require(++count <= 3, "Native fixture unexpectedly continued more than three Requests");
            std::cerr << "loop-probe: declare request " << count << std::endl;
            auto stage = declare_request(session);
            const auto turn_id = start_request(session, std::move(stage));
            auto status = wait_request(session);
            while (!status.model_finished)
            {
                std::this_thread::yield();
                status = request_status(session);
            }
            if (command.value("tools", false) && count == 1)
            {
                require(status.tools_seen == 1 && status.next_tool.has_value(), "Native tool call was lost");
                const json result{
                    {"value",
                     {{"results",
                       json::array({{{"id", "list"}, {"value", json::array()}, {"error", nullptr}}})}}},
                    {"error", nullptr}};
                submit_external_tool_result(session, turn_id, 0, "native-loop-call", "Execute", result);
                approve_tool(session, turn_id, 0);
                (void)enqueue_user_message(session, "steer-tool", "Steering while tool loop continues");
            }
            if (command.value("tools", false) && count == 2)
                (void)enqueue_user_message(session, "steer-final",
                                           "Continue after the intermediate final answer");
            std::cerr << "loop-probe: complete request " << count << std::endl;
            complete_request(session, turn_id);
        }
        (void)close_session(std::move(session));
        detail::checked_port(test_event_port(),
            event_port::Emit{"provider", event_port::Level::info, "loop_probe_done", {}, {}});
        provider_reader.join();
        detail::checked_port(test_event_port(), event_port::Close{provider_registration});
        if (provider_error)
            std::rethrow_exception(provider_error);
        detail::checked_port(test_event_port(),
            event_port::Emit{"sessions_v2", event_port::Level::info, "loop_probe_done", {}, {}});
        reader.join();
        detail::checked_port(test_event_port(), event_port::Close{registration});
        if (reader_error)
            std::rethrow_exception(reader_error);
        require(!observed.empty(), "No native lifecycle evidence");
        const auto loop = observed.front().at("data").at("loop_id").get<std::string>();
        require(loop.starts_with("loop_") && loop.size() == 37, "Invalid native loop identity");
        require(!provider_loops.empty(), "Provider events lost native loop reference");
        for (const auto& provider_loop : provider_loops)
            require(provider_loop == loop, "Provider event reference differs from native loop");
        unsigned starts = 0;
        for (const auto& event : observed)
        {
            require(event.at("data").at("loop_id") == loop, "Native lifecycle changed loop_id");
            if (event.at("type") == "request_start")
                ++starts;
        }
        require(starts == count, "Native Request events did not match executed Requests");
        return {{"loop_id", loop}, {"requests", count}, {"events", observed}};
    }
    catch (...)
    {
        (void)event_port::port(event_port::Close{provider_registration});
        if (provider_reader.joinable())
            provider_reader.join();
        (void)event_port::port(event_port::Close{registration});
        if (reader.joinable())
            reader.join();
        throw;
    }
}
} // namespace

int main()
{
    std::string line;
    while (std::getline(std::cin, line))
    {
        try
        {
            std::cout << json{{"value", run(json::parse(line))}, {"error", nullptr}}.dump() << std::endl;
        }
        catch (const sessions_v2::ErrorException& error)
        {
            std::cout << json{{"value", nullptr}, {"error", error.error()}}.dump() << std::endl;
            return 1;
        }
        catch (const std::exception& error)
        {
            std::cerr << error.what() << '\n';
            return 1;
        }
    }
    return 0;
}
