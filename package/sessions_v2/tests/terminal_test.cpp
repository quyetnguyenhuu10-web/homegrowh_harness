#include "event_port_fixture.h"
#include <tool/terminal/registry.h>
#include <tool/terminal/process.h>
#include <error/error.shared_leaf.h>
#include <iostream>
int main()
{
    using json = nlohmann::json;
    try
    {
        std::filesystem::path workspace;
        sessions_v2::detail::RuntimeRequirements runtime;
        sessions_v2::detail::TerminalRegistry terminals(test_event_port(), workspace, runtime, 1000);
        // SESSION_V2_TERMINAL_NOTE(2026-10-12): Simulates two consecutive
        // native Sessions in one living runtime owner without launching a
        // Windows account. The store persists after the first Session drops
        // its reference. Other conversations must never receive its registry.
        const auto first =
            sessions_v2::detail::acquire_terminal_registry(test_event_port(), "conversation-a", workspace, runtime, 1000);
        const auto address = first.get();
        auto second =
            sessions_v2::detail::acquire_terminal_registry(test_event_port(), "conversation-a", workspace, runtime, 1000);
        if (first != second)
            throw std::runtime_error("Terminal owner was not reused");
        second.reset();
        auto later =
            sessions_v2::detail::acquire_terminal_registry(test_event_port(), "conversation-a", workspace, runtime, 1000);
        if (later.get() != address)
            throw std::runtime_error("Registry died after Session close");
        auto network_changed = runtime;
        network_changed.network = account_sandbox::network_access::internet_client;
        auto reuse_after_network_change = sessions_v2::detail::acquire_terminal_registry(test_event_port(),
            "conversation-a", workspace, network_changed, 1000);
        if (reuse_after_network_change != later)
            throw std::runtime_error("Network change destroyed existing terminal owner");
        auto other =
            sessions_v2::detail::acquire_terminal_registry(test_event_port(), "conversation-b", workspace, runtime, 1000);
        if (other == later)
            throw std::runtime_error("Different conversations share terminal owner");
        const auto empty_list = later->execute({{"operation", "terminal_list"}});
        if (empty_list != json{{"terminals", json::array()}})
            throw std::runtime_error("Empty conversation returned terminal IDs");
        if (other->execute({{"operation", "terminal_list"}}) != empty_list)
            throw std::runtime_error("Different conversation returned an unexpected terminal");
        auto single = sessions_v2::detail::acquire_terminal_registry(test_event_port(), "", workspace, runtime, 1000);
        if (single == later)
            throw std::runtime_error("Unscoped Session borrowed persistent owner");
        auto changed_runtime = runtime;
        changed_runtime.read_execute_roots.push_back("another-read-root");
        bool rejected_owner = false;
        try
        {
            (void)sessions_v2::detail::acquire_terminal_registry(test_event_port(), "conversation-a", workspace, changed_runtime,
                                                                 1000);
        }
        catch (const sessions_v2::ErrorException& error)
        {
            rejected_owner = error.error().type == "permission_denied";
        }
        if (!rejected_owner)
            throw std::runtime_error("Terminal owner silently changed filesystem policy");
        const auto rejects = [&](const char* action, const char* type)
        {
            try
            {
                (void)terminals.execute(
                    {{"operation", "terminal_command"}, {"action", action}, {"terminalId", "term-unknown"}});
            }
            catch (const sessions_v2::ErrorException& error)
            {
                const auto packet = json(error.error());
                if (error.error().type != type || packet.size() != 6 || !packet["data"].is_array() ||
                    !packet["causes"].is_array())
                    throw std::runtime_error("Terminal control error schema changed");
                return;
            }
            throw std::runtime_error("Unauthorized/foreign terminal control was accepted");
        };
        rejects("status", "validation_error");
        rejects("close", "validation_error");
        rejects("kill", "validation_error");
        // TerminalRun always creates new terminal IDs.
        // Reject legacy single-command and implicit-stop fields before any
        // native launcher can start.
        const auto rejects_run = [&](const json& plan)
        {
            try
            {
                (void)terminals.execute(plan);
            }
            catch (const sessions_v2::ErrorException& issue)
            {
                if (issue.error().operation != "terminal_run" || issue.error().type != "validation_error")
                    throw std::runtime_error("TerminalRun returned the wrong input-validation error");
                return;
            }
            throw std::runtime_error("TerminalRun accepted a retired input shape");
        };
        rejects_run({{"operation", "terminal_run"}, {"command", "echo obsolete"}});
        rejects_run({{"operation", "terminal_run"}, {"commands", json::array()}});
        rejects_run({{"operation", "terminal_run"},
                     {"commands",
                      json::array({"one",        "two",          "three",        "four",        "five",
                                   "six",        "seven",        "eight",        "nine",        "ten",
                                   "eleven",     "twelve",       "thirteen",     "fourteen",    "fifteen",
                                   "sixteen",    "seventeen",    "eighteen",     "nineteen",    "twenty",
                                   "twenty-one", "twenty-two",   "twenty-three", "twenty-four", "twenty-five",
                                   "twenty-six", "twenty-seven", "twenty-eight", "twenty-nine", "thirty",
                                   "thirty-one", "thirty-two",   "thirty-three"})}});
        rejects_run(
            {{"operation", "terminal_run"}, {"commands", json::array({"echo ok"})}, {"stopBefore", false}});
        rejects_run({{"operation", "terminal_run"}, {"commands", json::array({""})}});
        try
        {
            (void)terminals.execute({{"operation", "terminal_run"},
                                     {"terminalId", "term-unknown"},
                                     {"commands", json::array({"echo ok"})}});
            throw std::runtime_error("TerminalRun accepted a foreign terminalId");
        }
        catch (const sessions_v2::ErrorException& issue)
        {
            if (issue.error().type != "validation_error")
                throw std::runtime_error("Retired terminalId input returned the wrong error");
        }
        try
        {
            (void)terminals.execute({{"operation", "terminal_command"},
                                     {"action", "input"},
                                     {"terminalId", "term-unknown"},
                                     {"commandId", 1},
                                     {"bytes", json::array({89, 69, 83, 13})}});
            throw std::runtime_error("TerminalInput accepted a foreign command owner");
        }
        catch (const sessions_v2::ErrorException& issue)
        {
            if (issue.error().type != "validation_error")
                throw std::runtime_error("Foreign TerminalInput returned the wrong error");
        }
        const json original{
            {"source", "tool_runtime"}, {"operation", "prepare_terminal_open"},  {"type", "validation_error"},
            {"message", "fixture"},     {"data", json::array({{{"code", 17}}})}, {"causes", json::array()}};
        json body{{"results", json::array({{{"ok", false}, {"value", nullptr}, {"error", original}}})}};
        json packet{{"tool_call", {{"function", {{"name", "TerminalManager"}}}}},
                    {"result", {{"content", body.dump()}}}};
        terminals.finish(packet);
        if (json::parse(packet["result"]["content"].get<std::string>())["results"][0]["error"] != original)
            throw std::runtime_error("Runtime validation error was rewritten");
        const json list_plan{{"operation", "terminal_list"}};
        json list_packet{
            {"tool_call", {{"function", {{"name", "TerminalList"}}}}},
            {"result",
             {{"content",
               json{{"results", json::array({{{"ok", true}, {"value", list_plan}, {"error", nullptr}}})}}
                   .dump()}}}};
        later->finish(list_packet);
        const auto list_result =
            json::parse(list_packet["result"]["content"].get<std::string>())["results"][0];
        if (!list_result.at("ok").get<bool>() ||
            list_result.at("value").at("terminals") != empty_list.at("terminals") ||
            !list_result.at("value").contains("modelText") ||
            list_result.at("value").at("modelText") != "terminals: 0\n")
            throw std::runtime_error("TerminalList did not finalize the tool runtime plan");
        if (sessions_v2::detail::terminal_base64(std::string("\xf0\x9f", 2)) != "8J8=" ||
            sessions_v2::detail::terminal_base64(std::string("\x98\x80", 2)) != "mIA=")
            throw std::runtime_error("Binary output delta corrupted a fragmented UTF-8 code point");
        std::cout << "Terminal ownership, foreign-kill rejection, raw errors and binary streaming PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
