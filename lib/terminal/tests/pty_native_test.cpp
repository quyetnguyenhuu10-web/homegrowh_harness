#include "terminal_pty.h"

#include <chrono>
#include <filesystem>
#include <iostream>
#include <stdexcept>
#include <string>
#include <thread>

namespace
{
void require(bool condition, const char* message)
{
    if (!condition)
        throw std::runtime_error(message);
}
} // namespace

int main(int argc, char** argv)
{
    if (argc != 2)
        return 2;
    try
    {
        terminal::launch config;
        config.executable = std::filesystem::absolute(argv[1]);
        config.workdir = std::filesystem::current_path();
        config.columns = 0;
        bool rejected = false;
        try
        {
            (void)terminal::pty::open(config);
        }
        catch (const std::invalid_argument&)
        {
            rejected = true;
        }
        require(rejected, "invalid dimensions were not rejected before launch");
        config.columns = 100;
        config.rows = 28;
        auto child = terminal::pty::open(config);
        std::uint64_t cursor = 0;
        std::string output;
        auto consume_until = [&](const std::string& expected)
        {
            const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(8);
            while (std::chrono::steady_clock::now() < deadline)
            {
                const auto received = child->read(cursor, 32 * 1024);
                cursor = received.at("cursor").get<std::uint64_t>();
                output += received.at("output").get<std::string>();
                if (output.find(expected) != std::string::npos)
                    return;
                std::this_thread::sleep_for(std::chrono::milliseconds(20));
            }
            throw std::runtime_error("PTY output not observed: " + expected + "; got=" + output);
        };
        consume_until("TERMINAL_PTY_READY");
        require(child->status().at("running") == true, "fixture exited before interactive input");
        child->resize(84, 32);
#if defined(_WIN32)
        child->write("NATIVE_INTERACTIVE\r");
#else
        child->write("NATIVE_INTERACTIVE\n");
#endif
        consume_until("TERMINAL_PTY_RECEIVED:NATIVE_INTERACTIVE");
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(8);
        auto status = child->status();
        while (status.at("running") == true && std::chrono::steady_clock::now() < deadline)
        {
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
            status = child->status();
        }
        require(status.at("running") == false && status.at("exitCode") == 0,
                "fixture did not exit successfully");
        require(child->status().at("exitCode") == 0, "repeat status lost child exit code");
        child->close();
        child->close();
        std::cout << "Native PTY validation, input/output, resize, status and close PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << "Native PTY test: " << error.what() << '\n';
        return 1;
    }
}
