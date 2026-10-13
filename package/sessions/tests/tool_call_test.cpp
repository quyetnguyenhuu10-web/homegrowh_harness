#include <tool/tool_call.h>
#include <context/tool_result_projection.h>
#include <error/error.h>
#include <sandbox>

#include <nlohmann/json.hpp>

#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>

namespace
{
    void require(bool condition, const char* message)
    {
        if (!condition)
            throw std::runtime_error(message);
    }
}

int main()
{
    try
    {
        std::ifstream rule_file(HH_TOOL_RESULT_RULES);
        require(rule_file.good(), "Cannot open tool-result rules");
        const auto tool_result_rules = nlohmann::json::parse(rule_file);
        const std::filesystem::path workspace = ".";
        const std::filesystem::path runtime = __FILE__;
        const std::filesystem::path settings = "settings.toml";
        const nlohmann::json definitions = nlohmann::json::array();
        const sandbox::config sandbox_config;
        const sandbox::config runtime_config{
            runtime,
            sandbox::filesystem_access::read_only};
        const auto original = sandbox::registry(
            {runtime, sandbox::filesystem_access::read_only},
            sandbox::registry_mode::reconcile);
        require(!original.final_error && !original.registered && original.path_errors.size() == 1,
            "sandbox accepted a file as a runtime permission root");

        sessions::detail::ToolCallHandler handler(
            workspace,
            runtime,
            settings,
            definitions,
            sandbox_config,
            runtime_config,
            sandbox::network_access::none,
            120000);

        const auto& error = original.path_errors.front().error;
        require(error.type == "unsupported_path", "file-root error type changed");
        require(error.data.front().at("reason") == "not_directory", "file-root reason was lost");
        const nlohmann::json packet(error);
        require(packet.size() == 6 && packet.at("data").is_array()
            && packet.at("causes").is_array(), "sandbox error contract changed");

        const nlohmann::json call{
            {"id", "call-timeout-1"},
            {"type", "function"},
            {"function", {{"name", "Shell"}, {"arguments", "{\"command\":\"sleep\"}"}}}
        };
        const sessions::Error timeout{
            "sessions", "approve_tool", "timeout", "Tool result exceeded its timeout",
            {{{"command_id", 1}, {"timeout_ms", 20}}}, {}
        };
        auto handled = sessions::detail::timeout_tool_result(call, timeout);
        require(handled.tool_call == call, "Timeout changed the original tool call");
        require(handled.result_message.at("role") == "tool", "Timeout did not produce a tool role");
        require(handled.result_message.at("tool_call_id") == "call-timeout-1",
            "Timeout lost tool call correlation");
        const nlohmann::json tool_result = nlohmann::json::parse(
            handled.result_message.at("content").get<std::string>());
        require(tool_result.at("call_id") == "call-timeout-1", "Timeout result call id differs");
        require(tool_result.at("results").size() == 1 && tool_result["results"][0]["ok"] == false,
            "Timeout must be an individual failed tool result");
        require(tool_result["results"][0]["error"] == nlohmann::json(timeout),
            "Timeout lost the structured Error tree");

        sessions::detail::project_tool_result_for_model(handled.result_message, tool_result_rules);
        const nlohmann::json model_result = nlohmann::json::parse(
            handled.result_message.at("content").get<std::string>());
        require(model_result["results"][0]["error"] == nlohmann::json(timeout),
            "Model context lost the timeout tool error");

        const nlohmann::json terminal_call{
            {"id", "terminal-cancelled"}, {"type", "function"},
            {"function", {{"name", "Terminal"}, {"arguments", "{}"}}}
        };
        const nlohmann::json native_plan{
            {"operation", "launch_detached"}, {"executable", "fake/worker"},
            {"arguments", nlohmann::json::array()}, {"working_directory", "."}
        };
        nlohmann::json prepared_packet{
            {"tool_call", terminal_call},
            {"result", {{"role", "tool"}, {"tool_call_id", "terminal-cancelled"},
                {"content", nlohmann::json{{"results", nlohmann::json::array({
                    {{"ok", true}, {"value", native_plan}, {"error", nullptr}}
                })}}.dump()}}}
        };
        std::stop_source cancelled;
        cancelled.request_stop();
        sessions::detail::finish_terminal_launch(prepared_packet, sandbox_config,
            sandbox_config, runtime, sandbox::network_access::none, cancelled.get_token());
        const auto cancelled_content = nlohmann::json::parse(
            prepared_packet["result"]["content"].get<std::string>());
        require(cancelled_content["results"][0]["ok"] == false,
            "Cancelled Terminal launch was incorrectly treated as success");
        require(cancelled_content["results"][0]["error"]["type"] == "cancelled",
            "Cancelled Terminal launch lost its structured error");

        std::cout << "sessions tool call and timeout result tests passed\n";
        return 0;
    }
    catch (...)
    {
        std::cerr << nlohmann::json(sessions::detail::exception_error(
            "tool_call_test", std::current_exception())).dump() << '\n';
        return 1;
    }
}
