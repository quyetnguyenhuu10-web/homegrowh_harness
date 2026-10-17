#include <terminal>

#include <nlohmann/json.hpp>

#include <chrono>
#include <cerrno>
#include <filesystem>
#include <iostream>
#include <stdexcept>
#include <string>
#include <thread>

#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

namespace
{
    using clock = std::chrono::steady_clock;

    nlohmann::json request_ready(const std::string& id, const nlohmann::json& data)
    {
        // Test-only observation window. lib/terminal never retries requests.
        const auto deadline = clock::now() + std::chrono::seconds(6);
        while (clock::now() < deadline)
        {
            try { return terminal::request(id, data); }
            catch (const std::system_error& error)
            {
                if (error.code().value() != ENOENT && error.code().value() != ECONNREFUSED)
                    throw;
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
        }
        throw std::runtime_error("terminal worker did not create Linux socket");
    }

    void require(bool ok, const char* what)
    {
        if (!ok) throw std::runtime_error(what);
    }
}

int main(int argc, char** argv)
{
    if (argc != 3) return 2;
    const std::filesystem::path worker(argv[1]);
    const std::filesystem::path fixture(argv[2]);
    const std::string endpoint = "hhterm-linux-" + std::to_string(::getpid());
    const auto config = nlohmann::json{
        {"endpoint", endpoint}, {"executable", fixture.string()},
        {"arguments", nlohmann::json::array()},
        {"working_directory", std::filesystem::current_path().string()},
        {"columns", 100}, {"rows", 28}
    }.dump();

    const pid_t child = ::fork();
    if (child < 0) return 2;
    if (child == 0)
    {
        ::execl(worker.c_str(), worker.c_str(), config.c_str(), nullptr);
        _exit(127);
    }
    const std::string id = terminal::make_id(endpoint, static_cast<std::uint64_t>(child));
    try
    {
        const auto start = request_ready(id, {{"action", "status"}});
        require(start.at("ok") == true, "terminal status failed");

        std::uint64_t cursor = 0;
        std::string output;
        auto consume_until = [&](const std::string& expected)
        {
            const auto deadline = clock::now() + std::chrono::seconds(6);
            while (clock::now() < deadline)
            {
                const auto received = terminal::request(id, {{"action", "read"}, {"cursor", cursor}});
                require(received.at("ok") == true, "terminal read failed");
                const auto& value = received.at("value");
                cursor = value.at("cursor").get<std::uint64_t>();
                output += value.at("output").get<std::string>();
                if (output.find(expected) != std::string::npos) return;
                std::this_thread::sleep_for(std::chrono::milliseconds(20));
            }
            throw std::runtime_error("terminal output not observed: " + expected + "; got=" + output);
        };
        consume_until("TERMINAL_PTY_READY");
        const auto sent = terminal::request(id,
            {{"action", "write"}, {"command", "LINUX_INTERACTIVE"}, {"stopBefore", false}});
        require(sent.at("ok") == true, "terminal write failed");
        consume_until("TERMINAL_PTY_RECEIVED:LINUX_INTERACTIVE");

        const auto resized = terminal::request(id,
            {{"action", "resize"}, {"columns", 84}, {"rows", 32}});
        require(resized.at("ok") == true, "terminal resize failed");
        const auto status1 = terminal::request(id, {{"action", "status"}});
        const auto status2 = terminal::request(id, {{"action", "status"}});
        require(status1.at("ok") == true && status2.at("ok") == true,
            "repeat status after child exit failed");
        require(terminal::request(id, {{"action", "kill"}}).at("ok") == true,
            "terminal kill failed");
        int exit_code = 0;
        require(::waitpid(child, &exit_code, 0) == child
            && WIFEXITED(exit_code) && WEXITSTATUS(exit_code) == 0,
            "terminal worker did not exit cleanly");
        std::cout << "Linux terminal IPC/PTTY interaction PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << "Linux terminal test: " << error.what() << '\n';
        return 1;
    }
}
