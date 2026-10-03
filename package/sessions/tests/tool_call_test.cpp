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
        sandbox::process_request expected;
        expected.executable = runtime;
        expected.working_directory = workspace;
        expected.runtime_config = runtime_config;
        const auto original = sandbox::process(expected);
        require(original.error.has_value(), "OS accepted a C++ source file as an executable");
        require(original.error->type != "unsupported_path", "process validated a registration path");

        sessions::detail::ToolCallHandler handler(
            workspace,
            runtime,
            settings,
            definitions,
            sandbox_config,
            runtime_config,
            120000);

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
            require(nlohmann::json(error) == nlohmann::json(*original.error),
                "Session changed the original sandbox error");
            require(error.type == "system_error", "Session changed the native process error type");
            require(error.causes.empty(), "Session wrapped an independent native error");
            const nlohmann::json packet(error);
            require(packet.size() == 6 && packet.at("data").is_array()
                && packet.at("causes").is_array(), "Session error contract changed");
        }
        require(rejected, "Session ignored the native process failure");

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

