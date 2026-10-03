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
        const sandbox::config runtime_config{sandbox::read_only(runtime)};
        const auto original = sandbox::registry({{runtime, sandbox::permission::read_only}},
            sandbox::registry_mode::reconcile);
        require(!original.final_error && original.permissions.empty() && original.path_errors.size() == 1,
            "sandbox accepted a file as a runtime permission root");

        sessions::detail::ToolCallHandler handler(
            workspace,
            runtime,
            settings,
            definitions,
            sandbox_config,
            runtime_config,
            120000,
            sandbox::registry_mode::reconcile,
            sandbox::registry_mode::reconcile);

        const nlohmann::json raw = {
            {"type", "not-function"},
            {"function", {
                {"name", "read"},
                {"arguments", "{broken"}
            }}
        };

        bool rejected = false;
        try { (void)handler.execute(raw); }
        catch (const sessions::ErrorException& exception)
        {
            rejected = true;
            const auto& error = exception.error();
            require(nlohmann::json(error) == nlohmann::json(original.path_errors.front().error),
                "Session changed the original sandbox error");
            require(error.type == "unsupported_path", "Session changed the file-root error type");
            require(error.data.front().at("reason") == "not_directory", "Session lost the file-root reason");
            require(error.causes.empty(), "Session wrapped an independent file-root error");
            const nlohmann::json packet(error);
            require(packet.size() == 6 && packet.at("data").is_array()
                && packet.at("causes").is_array(), "Session error contract changed");
        }
        require(rejected, "Session accepted a file as a runtime permission root");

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

