#include <terminal>

#include <nlohmann/json.hpp>

#include <cstdint>
#include <iostream>
#include <stdexcept>
#include <string>

namespace
{
    void require(bool pass, const char* message)
    {
        if (!pass) throw std::runtime_error(message);
    }
}

int main(int argc, char** argv)
{
    try
    {
        if (argc > 2 && std::string(argv[1]) == "--kill")
        {
            for (int i = 2; i < argc; ++i)
            {
                const auto response = terminal::request(argv[i], {{"action", "kill"}});
                if (response.at("ok") != true || response.at("value").at("killed") != true)
                    throw std::runtime_error("terminal kill failed: " + response.dump());
                std::cout << "KILLED " << argv[i] << '\n';
            }
            return 0;
        }
        const auto id = terminal::make_id("hhterm-example", 1234);
        require(id == "hhterm-example_p1234", "terminal identifier lost the PID");
        const terminal::Error root{"terminal", "ReadFile", "system_error", "native IPC failed",
            {{{"api", "ReadFile"}, {"code", 232}, {"category", "win32"}}}, {}};
        const terminal::Error nested{"terminal", "receive", "dependency_error",
            "unable to receive terminal frame", nlohmann::json::array(), {root}};
        const auto decoded = nlohmann::json(nested).get<terminal::Error>();
        require(decoded.causes.size() == 1 && decoded.causes[0].data.at(0).at("code") == 232
            && nlohmann::json(decoded) == nlohmann::json(nested),
            "terminal Error round-trip lost native cause or metadata");
        for (const auto& invalid : {"", "invalid", "hhterm-example_p0", "hhterm-example_pABC"})
        {
            bool rejected = false;
            try { (void)terminal::request(invalid, {{"action", "status"}}); }
            catch (const std::invalid_argument&) { rejected = true; }
            require(rejected, "malformed terminal identifier was not rejected");
        }

#if defined(_WIN32)
        // An executable within its writable workspace is rejected before any
        // process is created. Keep the original validation Error and metadata.
        terminal::service_launch unsafe_launch;
        unsafe_launch.executable = std::filesystem::canonical(argv[0]);
        unsafe_launch.workspace = unsafe_launch.executable.parent_path();
        unsafe_launch.bootstrap = "{}";
        bool rejected_unsafe_service = false;
        try { (void)terminal::launch_service(unsafe_launch); }
        catch (const terminal::ErrorException& error)
        {
            const auto& failure = error.error();
            rejected_unsafe_service = failure.source == "terminal" &&
                failure.operation == "launch_service" && failure.type == "validation_error" &&
                failure.causes.empty() && failure.data.size() == 1 &&
                failure.data.at(0).at("path") == unsafe_launch.executable.string();
        }
        require(rejected_unsafe_service, "unsafe service launch lost validation error or started a process");
#endif

        // An explicit externally created worker can be passed as an optional
        // argument. Normal CTest requires no pre-existing processes or IPC.
        if (argc == 2)
        {
            const auto response = terminal::request(argv[1], {{"action", "status"}});
            require(response.at("ok") == true, "live terminal status failed");
            require(response.at("value").contains("pid"), "terminal status missing PID");
        }
        else if (argc != 1)
            throw std::invalid_argument("usage: terminal_api_test [terminal_id]");

        std::cout << "terminal id and optional live IPC contract PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << "terminal_api_test: " << error.what() << '\n';
        return 1;
    }
}
