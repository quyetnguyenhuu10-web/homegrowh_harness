#include <sandbox>
#include <terminal>

#include <nlohmann/json.hpp>

#include <chrono>
#include <cstdlib>
#include <filesystem>
#include <iostream>
#include <stdexcept>
#include <string>
#include <thread>

namespace
{
    using clock = std::chrono::steady_clock;

    nlohmann::json inspect(const std::string& id, const nlohmann::json& command)
    {
        const auto packet = terminal::request(id, command);
        if (packet.at("ok") != true)
            throw std::runtime_error("Terminal returned error: " + packet.dump());
        return packet.at("value");
    }
}

int main(int argc, char** argv)
{
    if (argc != 4)
    {
        std::cerr << "Usage: sessions_terminal_native_integration <workspace> <terminal_worker.exe> <pty_fixture.exe>\n";
        return 2;
    }
    try
    {
        const std::filesystem::path workspace(argv[1]);
        const std::filesystem::path worker_binary(argv[2]);
        const std::filesystem::path console_binary(argv[3]);
        const auto marker = std::to_string(clock::now().time_since_epoch().count());
        const auto folder = workspace / ("hh_native_terminal_test_" + marker);
        std::filesystem::create_directory(folder);
        const auto worker = folder / "terminal_session.exe";
        const auto console = folder / "console_fixture.exe";
        std::filesystem::copy_file(worker_binary, worker);
        std::filesystem::copy_file(console_binary, console);

        const auto access = sandbox::apply_access(workspace, sandbox::filesystem_access::read_write,
            false, sandbox::registry_mode::reconcile);
        if (access.error)
            throw std::runtime_error("Sandbox ACL setup failed: " + nlohmann::json(*access.error).dump());
        const auto runtime_access = sandbox::apply_access(worker_binary.parent_path(),
            sandbox::filesystem_access::read_only, false, sandbox::registry_mode::reconcile);
        if (runtime_access.error)
            throw std::runtime_error("Sandbox runtime ACL failed: " + nlohmann::json(*runtime_access.error).dump());

        const std::string endpoint = "hhterm-native-" + marker;
        sandbox::detached_process_request request;
        request.executable = worker;
        request.working_directory = workspace;
        request.config = access.value->filesystem;
        request.runtime_config = runtime_access.value->filesystem;
        request.allow_pty_devices = true;
        request.arguments = {nlohmann::json{
            {"endpoint", endpoint}, {"executable", console.string()},
            {"arguments", nlohmann::json::array()}, {"working_directory", workspace.string()},
            {"columns", 100}, {"rows", 28}
        }.dump()};
        const auto launched = sandbox::launch_detached(request);
        if (launched.error)
            throw std::runtime_error("Detached sandbox launch failed: " + nlohmann::json(*launched.error).dump());
        const std::string id = terminal::make_id(endpoint, launched.value->process_id);

        // A test-only observation window. No timeout, retry, sleep, or policy
        // exists inside terminal::request or sandbox::launch_detached.
        const auto deadline = clock::now() + std::chrono::seconds(9);
        std::string output;
        std::uint64_t cursor = 0;
        bool ready = false;
        while (clock::now() < deadline)
        {
            try
            {
                const auto value = inspect(id, {{"action", "read"}, {"cursor", cursor}});
                cursor = value.at("cursor").get<std::uint64_t>();
                output += value.at("output").get<std::string>();
                if (output.find("TERMINAL_PTY_READY") != std::string::npos)
                {
                    ready = true;
                    break;
                }
            }
            catch (const std::system_error&) { /* Worker has not created IPC yet. */ }
            std::this_thread::sleep_for(std::chrono::milliseconds(40));
        }
        if (!ready)
        {
            nlohmann::json status;
            try { status = inspect(id, {{"action", "status"}}); }
            catch (const std::exception& e) { status = {{"error", e.what()}}; }
            nlohmann::json attempted_input;
            try
            {
                attempted_input = inspect(id, {{"action", "write"}, {"command", "INTERACTIVE_OK"},
                    {"stopBefore", false}});
                std::this_thread::sleep_for(std::chrono::milliseconds(120));
                const auto after_input = inspect(id, {{"action", "read"}, {"cursor", cursor}});
                output += after_input.value("output", std::string{});
            }
            catch (const std::exception& e) { attempted_input = {{"error", e.what()}}; }
            throw std::runtime_error("PTY did not produce ready text; status=" + status.dump()
                + "; write_diagnostic=" + attempted_input.dump() + "; output=" + output);
        }

        // This fixture IS the foreground interactive process. Its input must
        // not invoke stopBefore (whose default is true for shell commands).
        inspect(id, {{"action", "write"}, {"command", "INTERACTIVE_OK"},
            {"stopBefore", false}});
        bool confirmed = false;
        while (clock::now() < deadline)
        {
            const auto value = inspect(id, {{"action", "read"}, {"cursor", cursor}});
            cursor = value.at("cursor").get<std::uint64_t>();
            output += value.at("output").get<std::string>();
            if (output.find("TERMINAL_PTY_RECEIVED:INTERACTIVE_OK") != std::string::npos)
            {
                confirmed = true;
                break;
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(40));
        }
        if (!confirmed) throw std::runtime_error("PTY input not received: " + output);
        inspect(id, {{"action", "resize"}, {"columns", 110}, {"rows", 30}});
        inspect(id, {{"action", "kill"}});

#if defined(_WIN32)
        // Exercise automatic Enter and explicit interrupt in an actual shell.
        const char* comspec = std::getenv("ComSpec");
        if (comspec == nullptr || *comspec == '\0')
            throw std::runtime_error("ComSpec not available for Ctrl+C PTY probe");
        const std::string shell_endpoint = endpoint + "-flags";
        request.arguments = {nlohmann::json{
            {"endpoint", shell_endpoint}, {"executable", comspec},
            {"arguments", nlohmann::json::array({"/D", "/Q"})},
            {"working_directory", folder.string()},
            {"columns", 100}, {"rows", 28},
            {"command", "echo TERMINAL_BOOTSTRAP_OK"}
        }.dump()};
        request.working_directory = folder;
        const auto shell = sandbox::launch_detached(request);
        if (shell.error)
            throw std::runtime_error("Ctrl+C PTY shell launch failed: " + nlohmann::json(*shell.error).dump());
        const std::string shell_id = terminal::make_id(shell_endpoint, shell.value->process_id);
        bool shell_ready = false;
        const auto shell_deadline = clock::now() + std::chrono::seconds(12);
        while (clock::now() < shell_deadline)
        {
            try
            {
                const auto state = inspect(shell_id, {{"action", "status"}});
                if (state.at("running") == true) { shell_ready = true; break; }
            }
            catch (const std::system_error&) { /* Worker has not created IPC yet. */ }
            std::this_thread::sleep_for(std::chrono::milliseconds(40));
        }
        if (!shell_ready) throw std::runtime_error("Ctrl+C PTY shell not ready");
        const auto first_write = inspect(shell_id, {{"action", "write"},
            {"command", "echo TERMINAL_AUTO_ENTER_OK"}, {"stopBefore", false}});

        std::uint64_t shell_cursor = 0;
        std::string shell_output;
        bool shell_verified = false;
        while (clock::now() < shell_deadline)
        {
            const auto data = inspect(shell_id, {{"action", "read"}, {"cursor", shell_cursor}});
            shell_cursor = data.at("cursor").get<std::uint64_t>();
            shell_output += data.at("output").get<std::string>();
            if (shell_output.find("TERMINAL_AUTO_ENTER_OK") != std::string::npos
                && shell_output.find("TERMINAL_BOOTSTRAP_OK") != std::string::npos)
            {
                shell_verified = true;
                break;
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(40));
        }
        if (!shell_verified)
        {
            nlohmann::json diagnostic_status;
            try { diagnostic_status = inspect(shell_id, {{"action", "status"}}); }
            catch (const std::exception& error) { diagnostic_status = {{"error", error.what()}}; }
            throw std::runtime_error("Bootstrap command or automatic Enter PTY check failed: "
                + shell_output + "; write=" + first_write.dump()
                + "; status=" + diagnostic_status.dump());
        }
        // Start a child without interrupting the shell, then send Ctrl+C.
        // Do not inspect or assert the resulting process state: Ctrl+C is PTY
        // input, not process management. The tool only acknowledges submission.
        inspect(shell_id, {{"action", "write"},
            {"command", "ping -n 30 127.0.0.1 > nul"}, {"stopBefore", false}});
        std::this_thread::sleep_for(std::chrono::milliseconds(250));
        const auto stop_requested_at = clock::now();
        const auto stopped = inspect(shell_id, {{"action", "write"},
            {"command", "echo TERMINAL_STOP_BEFORE_OK"}, {"stopBefore", true}});
        // The test bounds only the IPC acknowledgement, not command execution.
        if (clock::now() - stop_requested_at > std::chrono::seconds(4))
            throw std::runtime_error("stopBefore did not promptly acknowledge Ctrl+C input");
        if (stopped.at("stoppedBefore") != true)
            throw std::runtime_error("stopBefore was not acknowledged");
        const auto kill_requested_at = clock::now();
        const auto killed = inspect(shell_id, {{"action", "kill"}});
        if (clock::now() - kill_requested_at > std::chrono::seconds(4))
            throw std::runtime_error("kill waited for shell exit or PTY teardown");
        if (killed.at("killed") != true) throw std::runtime_error("Terminal.kill did not acknowledge termination");
#endif
        std::error_code ignored;
        std::filesystem::remove_all(folder, ignored);
        std::cout << "Native AppContainer PTY open/write/read/resize/kill PASS\n";
        return 0;
    }
    catch (const std::exception& e)
    {
        std::cerr << "Native PTY integration failed: " << e.what() << '\n';
        return 1;
    }
}
