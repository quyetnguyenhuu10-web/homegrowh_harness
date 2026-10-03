#include <tool/tool_call.h>
#include <error/error.h>
#include <sandbox>

#include <nlohmann/json.hpp>

#include <filesystem>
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

        std::cout << "sessions tool call tests passed\n";
        return 0;
    }
    catch (...)
    {
        std::cerr << nlohmann::json(sessions::detail::exception_error(
            "tool_call_test", std::current_exception())).dump() << '\n';
        return 1;
    }
}
