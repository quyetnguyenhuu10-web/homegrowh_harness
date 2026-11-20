#include "event_port_fixture.h"
#include <tool/tool_worker.h>
#include <tool/tool_call.h>
#include <tool/computer_resident.h>
#include <session/runtime_requirements.h>
#include <account_sandbox>
#include <Windows.h>
#include <nlohmann/json.hpp>
#include <chrono>
#include <filesystem>
#include <iostream>
#include <string>
#include <stop_token>

#ifndef HH_UNRESTRICTED_FIXTURE
#error "unrestricted fixture required"
#endif

namespace
{
    nlohmann::json tool(const std::string& name, const std::string& args = "{}")
    {
        return {{"id", name}, {"type", "function"},
            {"function", {{"name", name}, {"arguments", args}}}};
    }

    void require(bool condition, const char* reason)
    {
        if (!condition) throw std::runtime_error(reason);
    }

    nlohmann::json content(const sessions_v2::detail::HandledToolCall& entry)
    {
        return nlohmann::json::parse(entry.result_message.at("content").get<std::string>());
    }

    void test_fixture()
    {
        // The unrestricted runner still supports ToolWorker users, but the
        // production Computer Use path is no longer coupled to this worker.
        account_sandbox::native_request request;
        request.workspace = std::filesystem::current_path();
        request.working_directory = request.workspace;
        request.executable = HH_UNRESTRICTED_FIXTURE;
        request.stdin_data = nlohmann::json{
            {"mode", "stream"}, {"version", 1},
            {"tool_definitions", nlohmann::json::array({
                {{"type", "function"}, {"function", {{"name", "ComputerScanWindows"},
                    {"parameters", nlohmann::json::object()}}}}
            })}
        }.dump() + "\n";
        sessions_v2::detail::ToolWorker worker(std::move(request), {}, true);
        const auto packet = worker.execute(tool("ComputerScanWindows"), 12000);
        const auto result = nlohmann::json::parse(packet.at("result").at("content").get<std::string>());
        require(!result.at("restricted").get<bool>(), "Fixture unexpectedly ran under PSEC");
        require(result.at("definition_count") == 1, "Fixture worker definitions changed");
        worker.finish();
    }

    void test_real(const std::filesystem::path& executable, bool hold_visual = false)
    {
        // A Session owns ONE process, but never a permanent IPC worker.
        sessions_v2::detail::RuntimeRequirements runtime;
        runtime.runtime_path = std::filesystem::current_path() / "configs" / "runtimev2.toml";
        runtime.tool_runtime_executable = executable;
        runtime.tool_runtime_arguments = {"--", "tool_runtime"};
        runtime.read_execute_roots = {executable.parent_path()};
        nlohmann::json definitions = nlohmann::json::array();
        for (const char* name : {"ComputerRegisterSession", "ComputerCancelSession",
            "ComputerScanWindows", "ComputerGetWindow"})
            definitions.push_back({{"type", "function"},
                {"function", {{"name", name}, {"parameters", nlohmann::json::object()}}}});

        sessions_v2::detail::ToolCallHandler handler(test_event_port(), std::filesystem::current_path(),
            runtime, definitions, 12000);
        require(content(handler.execute(tool("ComputerScanWindows"))).dump().find("session_inactive")
            != std::string::npos, "Computer Use allowed a command before registration");
        require(content(handler.execute(tool("ComputerRegisterSession")))["results"][0]["value"]["active"]
            == true, "Registration did not activate Computer Use");
        if (hold_visual)
        {
            std::cout << "COMPUTER_VISUAL_READY" << std::endl;
            Sleep(7000); // optional manual visual/screenshot inspection; no clicks
        }
        require(content(handler.execute(tool("ComputerScanWindows")))["results"][0]["ok"] == true,
            "Computer scan failed after registration");
        handler.finish_worker(); // provider Request boundary, not Session end
        require(content(handler.execute(tool("ComputerScanWindows")))["results"][0]["ok"] == true,
            "Computer process did not survive provider Request boundary");
        // A malformed connection/call must not poison an otherwise healthy
        // registered process (unlike the previous computer_worker_failure_).
        auto invalid = handler.execute(tool("ComputerGetWindow", "{BROKEN"));
        require(content(invalid)["results"][0]["ok"] == false,
            "Malformed request unexpectedly succeeded");
        require(content(handler.execute(tool("ComputerScanWindows")))["results"][0]["ok"] == true,
            "Computer process unusable after a failed client request");
        require(content(handler.execute(tool("ComputerCancelSession")))["results"][0]["value"]["active"]
            == false, "Cancellation did not disable Computer Use");
        require(content(handler.execute(tool("ComputerScanWindows"))).dump().find("session_inactive")
            != std::string::npos, "Computer scan allowed after cancellation");
        require(content(handler.execute(tool("ComputerRegisterSession")))["results"][0]["value"]["active"]
            == true, "Could not re-register after cancellation");
        require(content(handler.execute(tool("ComputerScanWindows")))["results"][0]["ok"] == true,
            "New Computer process unavailable after re-registration");
        handler.cancel_worker(); // ends Session: kills owner process

        HANDLE observed = nullptr;
        {
            sessions_v2::detail::ComputerResident owner(executable, std::filesystem::current_path());
            const auto pid = owner.pid();
            require(pid != 0, "Computer owner did not start process");
            observed = OpenProcess(SYNCHRONIZE, FALSE, pid);
            require(observed != nullptr, "Could not observe resident process lifetime");
            require(owner.execute(tool("ComputerRegisterSession"), 12000, {})["result"]["tool_call_id"]
                == "ComputerRegisterSession", "Native registration failed");
            // Deliberately invalid protocol frame: the resident server rejects
            // it, then accepts a fresh connection WITHOUT restarting its PID.
            try
            {
                nlohmann::json invalid_call = {{"id", "bad"}, {"type", "function"},
                    {"function", {{"name", "ComputerScanWindows"}}}};
                (void)owner.execute(invalid_call, 12000, {});
            }
            catch (...) { /* expected: rejected protocol packet */ }
            require(owner.execute(tool("ComputerScanWindows"), 12000, {})["result"]["tool_call_id"]
                == "ComputerScanWindows", "Client failure killed resident Computer Use");
            require(owner.pid() == pid, "Computer process was replaced after worker/client failure");
        }
        const auto exited = WaitForSingleObject(observed, 3000);
        CloseHandle(observed);
        require(exited == WAIT_OBJECT_0, "Computer resident survived owner destruction");
    }
}

int main(int argc, char** argv)
{
    try
    {
        if (argc >= 2) test_real(std::filesystem::absolute(argv[1]),
            argc == 3 && std::string_view(argv[2]) == "--hold-visual");
        else test_fixture();
        std::cout << "SESSION_COMPUTER_OWNER_INDEPENDENT_WORKER_PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 2;
    }
}
