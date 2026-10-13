#include <tool/tool_worker.h>
#include <error/error.h>
#include <sandbox>

#include <nlohmann/json.hpp>

#include <chrono>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>

namespace
{
    sandbox::config permission(
        const std::filesystem::path& path,
        sandbox::filesystem_access access)
    {
        // Reuse already provisioned ACLs; no registration/mutation from the probe.
        auto result = sandbox::apply_access(path, access, false, sandbox::registry_mode::reconcile);
        if (result.error)
            throw sessions::ErrorException(sessions::detail::convert_error<sessions::Error>(
                std::move(*result.error)));
        return std::move(result.value->filesystem);
    }

    nlohmann::json call(const std::string& id, const std::string& tool,
        const nlohmann::json& arguments)
    {
        return { {"id", id}, {"type", "function"},
            {"function", {{"name", tool}, {"arguments", arguments.dump()}}} };
    }
}

int main(int argc, char** argv)
{
    if (argc != 5)
    {
        std::cerr << "Usage: sessions_native_shell_integration <workspace> <runtime.exe> <settings.toml> <definitions.json>\n";
        return 2;
    }
    try
    {
        const std::filesystem::path workspace(argv[1]);
        const std::filesystem::path runtime(argv[2]);
        const std::filesystem::path settings(argv[3]);
        std::ifstream definitions_stream(argv[4]);
        if (!definitions_stream)
            throw std::runtime_error("Could not read tool definitions");
        const nlohmann::json definitions = nlohmann::json::parse(definitions_stream);

        sandbox::process_request request;
        request.executable = runtime;
        request.working_directory = workspace;
        request.config = permission(workspace, sandbox::filesystem_access::read_write);
        request.runtime_config = permission(runtime.parent_path(), sandbox::filesystem_access::read_only);
        auto merged = request.runtime_config.merge(permission(settings.parent_path(), sandbox::filesystem_access::read_only));
        if (merged.error)
            throw sessions::ErrorException(sessions::detail::convert_error<sessions::Error>(std::move(*merged.error)));
        request.stdin_data = nlohmann::json{
            {"mode", "stream"}, {"version", 1},
            {"settings_path", settings.string()}, {"tool_definitions", definitions}
        }.dump() + "\n";
        request.timeout = std::chrono::seconds(80);

        sessions::detail::ToolWorker worker(std::move(request));
        const auto check = [&](const nlohmann::json& tool_call, const std::string& expected)
        {
            const auto start = std::chrono::steady_clock::now();
            const auto packet = worker.execute(tool_call, 18000);
            const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
                std::chrono::steady_clock::now() - start).count();
            const auto result = nlohmann::json::parse(packet.at("result").at("content").get<std::string>());
            const auto& item = result.at("results").at(0);
            if (!item.at("ok").get<bool>() || item.at("value").at("output").get<std::string>().find(expected) == std::string::npos)
                throw std::runtime_error("Wrong tool result: " + packet.dump().substr(0, 1200));
            std::cout << tool_call.at("function").at("name").get<std::string>()
                << " " << tool_call.at("id").get<std::string>()
                << " " << elapsed << " ms PASS\n" << std::flush;
        };
        check(call("native-shell-1", "Shell", {
            {"command", "echo NATIVE_SHELL_SESSION_OK"}, {"description", "Native Shell AppContainer test"}, {"shell", "cmd"}
        }), "NATIVE_SHELL_SESSION_OK");
        check(call("native-shell-2", "Shell", {
            {"command", "echo NATIVE_SHELL_SESSION_SECOND"}, {"description", "Persistent tool worker test"}, {"shell", "auto"}
        }), "NATIVE_SHELL_SESSION_SECOND");
        worker.finish();
        return 0;
    }
    catch (...)
    {
        std::cerr << nlohmann::json(sessions::detail::exception_error(
            "native_shell_integration", std::current_exception())).dump(2) << '\n';
        return 1;
    }
}
