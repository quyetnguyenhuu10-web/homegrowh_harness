#include <shell>

#include <filesystem>
#include <iostream>
#include <fstream>
#include <chrono>
#include <stdexcept>

int main(int argc, char** argv)
{
    try
    {
        if (argc != 1) throw std::runtime_error("Native Shell API test takes no arguments");
        const auto workspace = std::filesystem::current_path();
#ifdef _WIN32
        const std::string shell = "cmd";
        const std::string failure_command = "exit /b 17";
#else
        const std::string shell = "sh";
        const std::string failure_command = "exit 17";
#endif
        const auto call = [&](const std::string& command) {
            auto output = shell::execute({
                {"command", command}, {"description", "Native Shell test"}, {"shell", shell}
            }, workspace);
            if (output.error) throw std::runtime_error(output.error->dump());
            return std::move(*output.value);
        };
        auto success = call("echo SHELL_NATIVE_TEST_OK");
        if (!success.is_object() || success.at("output").get<std::string>().find("SHELL_NATIVE_TEST_OK") == std::string::npos
            || success.at("metadata").at("exitCode") != 0
            || success.at("metadata").at("timedOut") != false
            || success.at("ansiOutput") != success.at("metadata").at("terminalOutput"))
            throw std::runtime_error("Native Shell result contract changed");
#ifdef _WIN32
        const auto script = workspace / ("quoted shell " + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()) + ".cmd");
        struct cleanup { std::filesystem::path path; ~cleanup() { std::error_code code; std::filesystem::remove(path, code); } } owned{script};
        { std::ofstream file(script); file << "@echo QUOTED_COMMAND_OK\n";
          if (!file) throw std::runtime_error("Cannot write quoted cmd fixture"); }
        const auto quoted = call("\"" + script.string() + "\"");
        if (quoted.at("metadata").at("exitCode") != 0 || quoted.at("output").get<std::string>().find("QUOTED_COMMAND_OK") == std::string::npos)
            throw std::runtime_error("cmd /S /C corrupted quoted command syntax");
#endif
        auto exit_failure = call(failure_command);
        if (exit_failure.at("metadata").at("exitCode") != 17)
            throw std::runtime_error("Nonzero shell exit was lost");
        auto invalid = shell::execute({
            {"command", "echo bad"}, {"description", "Reject private timeout"},
            {"timeout", 1}
        }, workspace);
        if (!invalid.error || invalid.error->at("type") != "validation_error"
            || invalid.error->at("operation") != "execute_shell")
            throw std::runtime_error("Independent Shell timeout unexpectedly accepted");
#ifdef _WIN32
        // An invalid UTF-8 command fails in the Win32 conversion leaf. The
        // native API code must survive into the public six-field error.
        auto invalid_utf8 = shell::execute({
            {"command", std::string("\xff", 1)}, {"description", "Invalid UTF-8"}, {"shell", "cmd"}
        }, workspace);
        if (!invalid_utf8.error || invalid_utf8.error->at("type") != "system_error"
            || invalid_utf8.error->at("operation") != "MultiByteToWideChar"
            || !invalid_utf8.error->at("data").is_array()
            || invalid_utf8.error->at("data").empty()
            || !invalid_utf8.error->at("data")[0].contains("code")
            || !invalid_utf8.error->at("causes").is_array())
            throw std::runtime_error("Native UTF-8 failure lost Win32 code or Error schema");
#endif
        std::cout << "native Shell executable, error and result tests passed\n";
        return 0;
    }
    catch (const std::exception& e)
    {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
