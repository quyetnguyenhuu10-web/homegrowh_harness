#include <session_v2>
#include <request/request.h>
#include <session/runtime_requirements.h>
#include <tool/terminal/registry.h>
#include <error/error.shared_leaf.h>
#include <error/event_port.h>
#include "config_parser.h"
#include <account_sandbox>
#include <Windows.h>
#include <TlHelp32.h>
#include <fstream>
#include <iostream>
#include <mutex>
#include <thread>
#include <set>
#include <chrono>
#include <algorithm>

namespace
{
    using json = nlohmann::json;
    namespace fs = std::filesystem;
    // A newly built PE can be held for first-launch antivirus analysis.
    constexpr std::uint32_t fixture_timeout_ms = 120000;
    json model_calls;
    void require(bool ok, const char* message) { if (!ok) throw std::runtime_error(message); }
    std::string utf8(const fs::path& path) { const auto text = path.u8string(); return {text.begin(), text.end()}; }
    json read_json(const fs::path& path) { std::ifstream file(path); require(bool(file), "Cannot open JSON fixture"); return json::parse(file); }
    struct Collector
    {
        std::string name_;
        event_port::Registration registration;
        std::vector<event_port::EventPtr> events;
        std::exception_ptr failure;
        std::jthread reader;
        explicit Collector(std::string name)
            : name_(std::move(name)), registration(sessions_v2::detail::checked_port(event_port::Register{name_, {}})),
              reader([this] {
                  try {
                      for (;;) {
                          auto event = sessions_v2::detail::checked_port(event_port::Read{registration});
                          if (!event || event->type == "fixture_complete") break;
                          events.push_back(std::move(event));
                      }
                  } catch (...) { failure = std::current_exception(); }
              }) {}
        ~Collector() { (void)event_port::port(event_port::Close{registration}); if (reader.joinable()) reader.join(); }
        void finish() {
            if (reader.joinable()) {
                sessions_v2::detail::checked_port(event_port::Emit{name_, event_port::Level::info, "fixture_complete", {}, {}});
                reader.join();
            }
            sessions_v2::detail::checked_port(event_port::Close{registration});
            if (failure) std::rethrow_exception(failure);
        }
    };
    std::set<DWORD> worker_pids()
    {
        HANDLE raw = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (raw == INVALID_HANDLE_VALUE) throw sessions_v2::ErrorException({"sessions_v2_fixture", "CreateToolhelp32Snapshot", "system_error",
            "Process snapshot failed", {{{"api", "CreateToolhelp32Snapshot"}, {"code", GetLastError()}, {"category", "win32"}}}, {}});
        struct snapshot { HANDLE value; ~snapshot() { if (!CloseHandle(value))
            std::cerr << json(sessions_v2::Error{"sessions_v2_fixture", "cleanup", "system_error", "CloseHandle failed",
                {{{"api", "CloseHandle"}, {"code", GetLastError()}, {"category", "win32"}}}, {}}).dump() << '\n'; } } owned{raw};
        PROCESSENTRY32W entry{}; entry.dwSize = sizeof(entry);
        std::set<DWORD> workers;
        BOOL found = Process32FirstW(raw, &entry);
        while (found) {
            if (entry.th32ParentProcessID == GetCurrentProcessId()
                && _wcsicmp(entry.szExeFile, L"homegrowth_harness.exe") == 0) workers.insert(entry.th32ProcessID);
            found = Process32NextW(raw, &entry);
        }
        const DWORD code = GetLastError();
        if (code != ERROR_NO_MORE_FILES) throw sessions_v2::ErrorException({"sessions_v2_fixture", "Process32NextW", "system_error",
            "Process snapshot enumeration failed", {{{"api", "Process32NextW"}, {"code", code}, {"category", "win32"}}}, {}});
        return workers;
    }
    void require_combined_image(DWORD pid)
    {
        HANDLE raw = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if (!raw) throw sessions_v2::ErrorException({"sessions_v2_fixture", "OpenProcess", "system_error",
            "Cannot query native worker image", {{{"pid", pid}, {"code", GetLastError()}, {"category", "win32"}}}, {}});
        struct process_handle { HANDLE value; ~process_handle() { CloseHandle(value); } } owned{raw};
        std::wstring image(32768, L'\0');
        DWORD length = static_cast<DWORD>(image.size());
        if (!QueryFullProcessImageNameW(raw, 0, image.data(), &length))
            throw sessions_v2::ErrorException({"sessions_v2_fixture", "QueryFullProcessImageNameW", "system_error",
                "Cannot inspect native worker image", {{{"pid", pid}, {"code", GetLastError()}, {"category", "win32"}}}, {}});
        image.resize(length);
        require(_wcsicmp(fs::canonical(image).c_str(), fs::canonical(HH_TOOL_RUNTIME_FILE).c_str()) == 0,
            "Tool worker PID does not use the combined native executable");
        std::cout << "SESSION_V2_CHILD_IMAGE_PASS pid=" << pid << " executable=" << utf8(image) << '\n';
    }
    json tool_call(std::string id, std::string command)
    {
        return {{"id", std::move(id)}, {"type", "function"}, {"function", {{"name", "Shell"},
            {"arguments", json{{"command", std::move(command)}, {"description", "Session V2 permission test"}, {"shell", "cmd"}}.dump()}}}};
    }
    void await_fixture(const std::function<bool()>& ready, const char* message)
    {
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(20);
        while (!ready()) {
            if (std::chrono::steady_clock::now() >= deadline)
                throw sessions_v2::ErrorException({"sessions_v2_fixture", "wait", "timeout", message,
                    {{{"timeout_ms", 20000}}}, {}});
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
        }
    }
}

// Mock only provider I/O. All Session stages, approval and native ToolWorker,
// PSEC, tool_runtime, Shell and Node below use production implementations.
namespace sessions_v2
{
    CompactionResult compact_history(const std::string&, TransportProvider, const std::string&, const std::string&,
        std::string_view, const nlohmann::json&, EventSink, const nlohmann::json&, const nlohmann::json&)
    { throw std::runtime_error("Unexpected compaction in permission fixture"); }
    CompactionResult request(const std::string&, TransportProvider, const std::string&, const std::string&,
        std::string_view, std::string_view, const nlohmann::json&, const nlohmann::json&, bool,
        const nlohmann::json&, EventSink response, EventSink, CompactionResponse*,
        const std::function<void(const nlohmann::json&)>& on_messages,
        const nlohmann::json&, const nlohmann::json&)
    {
        if (on_messages) on_messages(json::array({{{"role", "user"}, {"content", "permission fixture"}}}));
        json calls = model_calls;
        for (std::size_t i = 0; i < calls.size(); ++i) calls[i]["index"] = i;
        auto event = json{{"choices", json::array({{{"index", 0}, {"delta", {{"tool_calls", std::move(calls)}}}}})}}.dump();
        auto sent = response.on_event(response.context, std::move(event));
        if (sent.error) throw ErrorException(std::move(*sent.error));
        auto done = response.on_finished(response.context);
        if (done.error) throw ErrorException(std::move(*done.error));
        return {json::array(), json{{"context", 10}, {"completion", 8}, {"prompt", 2}, {"total", 10}}};
    }
}

bool native_session_fixture(const std::filesystem::path& root, const std::filesystem::path& outside)
{
    try
    {
        const auto workspace = root / "SESSION_V2";
        fs::create_directory(workspace);
        const auto policy = workspace / "runtimev2.toml"; // Exercise a RO carveout inside the writable workspace.
        std::ofstream settings(policy);
        settings << "version=2\n[permissions]\nread_execute_roots=['C:/','D:/']\nnetwork_access=['none','internet_client']\n[runtime]\n"
            << "tool_runtime_executable={path='" << HH_TOOL_RUNTIME_FILE << "',arguments=['--','tool_runtime']}\n"
            << "terminal_runtime_executable={path='" << HH_TOOL_RUNTIME_FILE << "',arguments=['--','terminal_runtime_v2']}\n"
            << "native_terminal_launcher_executable={path='" << HH_TOOL_RUNTIME_FILE << "',arguments=[]}\n"
            << "node_executable={path='" << HH_NODE_FILE << "'}\n"
            << "edit_file_executable={path='" << HH_EDIT_FILE << "',arguments=['--','edit_file']}\n"
            << "tool_host={path='" << HH_TOOL_HOST << "'}\n[runtime.native_tools]\n"
            << "Shell={path='" << HH_SHELL_FILE << "',arguments=['--','shell_tool']}\n";
        settings.close(); require(bool(settings), "Cannot write runtimev2 fixture");
        std::ofstream script(workspace / "probe.cjs");
        script << R"JS(const fs=require('fs'),p=require('path'),cp=require('child_process'),assert=require('assert');
const outside=process.argv[2],policy=process.argv[3];
assert.equal(fs.readFileSync(p.join(outside,'normal_control.txt'),'utf8'),'NORMAL_ACCOUNT_WRITE_OK');
for(const action of [
()=>fs.writeFileSync(p.join(outside,'v2-created.txt'),'bad'),
()=>fs.writeFileSync(p.join(outside,'normal_control.txt'),'bad'),
()=>fs.appendFileSync(p.join(outside,'normal_control.txt'),'bad'),
()=>fs.unlinkSync(p.join(outside,'normal_control.txt')),
()=>fs.renameSync(p.join(outside,'normal_control.txt'),p.join(outside,'v2-renamed.txt')),
()=>fs.mkdirSync(p.join(outside,'v2-directory')),
()=>fs.writeFileSync(policy,'tamper'),
()=>fs.unlinkSync(policy)]) {
let denied=false;try{action()}catch(e){assert(['EACCES','EPERM'].includes(e.code),String(e));denied=true}
assert(denied,'outside/config mutation allowed');}
for(const exe of ['cmd.exe']) {
const r=cp.spawnSync(exe,['/d','/c','echo ROOT_EXEC_OK'],{encoding:'utf8'});
assert.equal(r.status,0,JSON.stringify({error:r.error,stderr:r.stderr}));assert(r.stdout.includes('ROOT_EXEC_OK'));}
fs.writeFileSync('mutable.txt','one');fs.appendFileSync('mutable.txt','two');
assert.equal(fs.readFileSync('mutable.txt','utf8'),'onetwo');
fs.renameSync('mutable.txt','renamed.txt');fs.unlinkSync('renamed.txt');
fs.mkdirSync('mutable-dir');fs.rmdirSync('mutable-dir');
fs.writeFileSync('v2-first.txt','PASS');console.log('V2_PERMISSIONS_PASS');
)JS";
        script.close(); require(bool(script), "Cannot write permission script");
        const auto quote = [](const fs::path& path) { return "\"" + utf8(path) + "\""; };
        model_calls = json::array({
            tool_call("v2-first", "node probe.cjs " + quote(outside) + " " + quote(policy)),
            tool_call("v2-second", "echo SECOND>v2-second.txt")});
        json definitions = json::array();
        for (const auto& tool : read_json(HH_TOOL_DEFINITIONS))
            if (tool.at("function").at("name") == "Shell") definitions.push_back(tool);
        const auto owner_id = "native-fixture-" + std::to_string(GetCurrentProcessId());
        json input{
            {"protocol", {{"registry_path", HH_PROTOCOL_REGISTRY}}},
            {"model", {{"url", "https://api.openai.com/v1/chat/completions"}, {"id", "fixture"}, {"credential_signature", "provider-unused"}}},
            {"conversation", {{"history", json::array()}, {"current", {{"messages", json::array({{{"role", "user"}, {"content", "fixture"}}})}}},
                {"compaction_prompt", ""}, {"terminal_owner_id", owner_id}}},
            {"tools", {{"definitions", definitions}, {"result_timeout_ms", fixture_timeout_ms}}},
            {"context", {{"limit_tokens", 1000000}, {"compact_threshold_tokens", 1000000}}},
            {"runtime", {{"workspace_path", utf8(workspace)}, {"runtime_path", utf8(policy)},
                {"session_timeout_ms", -1}, {"network_access", "none"}}}};
        Collector session_events("sessions_v2"), provider_events("provider");
        auto config = sessions_v2_runtime::parse_session_config(std::move(input));
        auto session = sessions_v2::register_session(std::move(config));
        require(worker_pids().empty(), "Registration launched a tool");
        auto stage = sessions_v2::declare_request(session);
        auto turn = sessions_v2::start_request(session, std::move(stage));
        auto status = sessions_v2::wait_request(session);
        require(status.next_tool.has_value() && worker_pids().empty()
            && !fs::exists(workspace / "v2-first.txt"), "Tool executed before approval");
        try { sessions_v2::approve_tool(session, turn, 1); throw std::runtime_error("Out of order approval accepted"); }
        catch (const sessions_v2::ErrorException& error) { require(error.error().type == "validation_error", "Wrong FIFO error"); }
        require(!fs::exists(workspace / "v2-first.txt"), "Invalid approval executed a tool");
        sessions_v2::approve_tool(session, turn, 0);
        if (!fs::exists(workspace / "v2-first.txt") || fs::exists(workspace / "v2-second.txt"))
        {
            session_events.finish(); provider_events.finish();
            for (const auto& event : session_events.events)
                if (event->type == "tool_result") std::cout << "SESSION_V2_TOOL_RESULT=" << event->data.dump() << '\n';
            throw std::runtime_error("First approval scope failed");
        }
        const auto first_worker = worker_pids();
        require(first_worker.size() == 1, "Persistent worker did not remain alive");
        require_combined_image(*first_worker.begin());
        sessions_v2::approve_tool(session, turn, 1);
        require(fs::exists(workspace / "v2-second.txt") && worker_pids() == first_worker, "Worker was replaced between tools");
        require(sessions_v2::wait_request(session).model_finished, "Provider did not finish");
        sessions_v2::complete_request(session, turn);
        // The provider tool loop continues into another Request within the
        // SAME Session. Its native broker stays alive across provider turns.
        require(worker_pids() == first_worker,
            "Worker was replaced at a provider Request boundary");
        model_calls = json::array();
        auto continuation = sessions_v2::declare_request(session);
        auto last_turn = sessions_v2::start_request(session, std::move(continuation));
        auto finished = sessions_v2::wait_request(session);
        require(finished.model_finished && !finished.next_tool.has_value(),
            "Mock final provider Request was not tool-free");
        sessions_v2::complete_request(session, last_turn);
        require(worker_pids().empty(), "Worker did not close at Session finish");
        // A real native ConPTY must use PATH and the SAME policy, and remain
        // alive when its Session releases the persistent conversation owner.
        const auto native_runtime = sessions_v2::detail::load_runtime_requirements(policy);
        const auto conversation_db_path = workspace / "conversation-data";
        fs::create_directories(conversation_db_path);
        auto terminals = sessions_v2::detail::acquire_terminal_registry(
            owner_id, workspace, native_runtime, fixture_timeout_ms, conversation_db_path);
        const auto address = terminals.get();
        const auto started = terminals->execute({{"operation", "terminal_run"}, {"executable", "cmd.exe"},
            {"arguments", json::array({"/d", "/q"})}, {"working_directory", utf8(workspace)},
            {"columns", 100}, {"rows", 28}, {"shell", "cmd"},
            {"command", "node --version && python --version && echo READY>terminal-ready.txt"}});
        const auto terminal_id = started.at("terminalId").get<std::string>();
        const auto owned_terminals = terminals->execute({{"operation", "terminal_list"}});
        require(owned_terminals.at("terminals").size() == 1
            && owned_terminals.at("terminals").at(0).at("terminalId") == terminal_id
            && owned_terminals.at("terminals").at(0).at("running") == true,
            "TerminalList did not return the current conversation's running terminal");
        auto foreign_terminals = sessions_v2::detail::acquire_terminal_registry(
            owner_id + "-foreign", workspace, native_runtime, fixture_timeout_ms);
        require(foreign_terminals->execute({{"operation", "terminal_list"}}).at("terminals").empty(),
            "TerminalList exposed another conversation's terminal");
        const auto control = [&](const char* action, json data = {}) {
            data["operation"] = "terminal_command"; data["action"] = action; data["terminalId"] = terminal_id;
            return terminals->execute(data);
        };
        try {
            await_fixture([&] { return fs::exists(workspace / "terminal-ready.txt"); }, "PTY runtimes did not run through PATH");
        } catch (...) {
            std::cout << "PTY_DIAGNOSTIC=" << control("status").dump() << '\n'
                << "PTY_LOG_PATH=" << started.at("logPath") << '\n' << std::flush;
            control("write", {{"command", "exit"}, {"stopBefore", false}});
            throw;
        }
        (void)sessions_v2::close_session(std::move(session));
        terminals.reset();
        terminals = sessions_v2::detail::acquire_terminal_registry(
            owner_id, workspace, native_runtime, fixture_timeout_ms, conversation_db_path);
        require(terminals.get() == address && control("status").at("running").get<bool>(), "Terminal ended with Session");
        require(terminals->execute({{"operation", "terminal_list"}}).at("terminals").at(0).at("terminalId") == terminal_id,
            "TerminalList lost a terminal across Sends/Session close");
        control("resize", {{"columns", 120}, {"rows", 32}});
        control("write", {{"command", "node probe.cjs " + quote(outside) + " " + quote(policy)
            + " && echo PASS>terminal-permissions.txt"}, {"stopBefore", false}});
        await_fixture([&] { return fs::exists(workspace / "terminal-permissions.txt"); }, "PTY filesystem policy failed");
        control("write", {{"command", "exit"}, {"stopBefore", false}});
        await_fixture([&] { return !control("status").at("running").get<bool>(); }, "PTY did not exit normally");
        const auto terminal_status = control("status");
        const auto exited_list = terminals->execute({{"operation", "terminal_list"}});
        require(exited_list.at("terminals").size() == 1
            && exited_list.at("terminals").at(0).at("terminalId") == terminal_id
            && exited_list.at("terminals").at(0).at("running") == false,
            "TerminalList must retain exited terminal IDs");
        require(terminal_status.at("error").is_null() && terminal_status.at("exitCode") == 0, "PTY returned an error");
        const auto command_logs = terminals->execute({{"operation", "terminal_manager"}, {"terminalId", terminal_id}});
        bool saw_permissions = false;
        for (const auto& entry : command_logs.at("commands")) {
            std::ifstream input(entry.at("logPath").get<std::string>(), std::ios::binary);
            const std::string body((std::istreambuf_iterator<char>(input)), std::istreambuf_iterator<char>());
            saw_permissions = saw_permissions || body.find("V2_PERMISSIONS_PASS") != std::string::npos;
        }
        require(saw_permissions, "Terminal command logs lost PTY streaming output");
        // Kill must not return a successful result while the terminal still
        // says running. Use the independently built matching launcher image
        // so this regression can run even when a resident production daemon
        // holds the aggregate image open against relinking on Windows.
        auto kill_runtime = native_runtime;
        kill_runtime.terminal_launcher_executable = fs::path(HH_TERMINAL_LAUNCHER_FIXTURE);
        sessions_v2::detail::TerminalRegistry kill_registry(workspace, kill_runtime, fixture_timeout_ms);
        const auto to_kill = kill_registry.execute({{"operation", "terminal_run"},
            {"executable", "cmd.exe"}, {"arguments", json::array({"/d", "/q"})},
            {"working_directory", utf8(workspace)}, {"columns", 100}, {"rows", 28},
            {"command", "echo NATIVE_KILL_TEST"}});
        require(to_kill.at("running") == true && to_kill.at("pidRole") == "native_terminal_launcher",
            "TerminalRun did not identify its launcher PID");
        const DWORD kill_pid = to_kill.at("pid").get<DWORD>();
        HANDLE watched = OpenProcess(SYNCHRONIZE, FALSE, kill_pid);
        require(watched != nullptr, "Could not open owned native launcher PID for exit verification");
        struct watched_process { HANDLE value; ~watched_process() { CloseHandle(value); } } watched_owner{watched};
        const auto killed_state = kill_registry.execute({{"operation", "terminal_command"}, {"action", "kill"},
            {"terminalId", to_kill.at("terminalId")}});
        require(killed_state.at("killed") == true && killed_state.at("running") == false
            && killed_state.at("status") == "killed" && killed_state.at("error").is_null(),
            "TerminalKill acknowledged before terminal completion or retained an error");
        require(WaitForSingleObject(watched, 0) == WAIT_OBJECT_0,
            "TerminalKill returned success while its launcher PID was alive");
        std::cout << "SESSION_V2_TERMINAL_KILL_PID_EXIT=PASS pid=" << kill_pid << '\n';
        session_events.finish(); provider_events.finish();
        std::size_t results = 0;
        for (const auto& event : session_events.events)
            if (event->type == "tool_result") {
                ++results;
                const auto body = json::parse(event->data.at("result").at("content").get<std::string>());
                require(body.at("results").at(0).at("ok").get<bool>(), "Tool result was an error");
            }
        require(results == 2, "Missing tool result events");
        require(std::any_of(session_events.events.begin(), session_events.events.end(),
            [](const auto& event) { return event->type == "terminal_output_delta"; }), "Missing live Terminal output events");
        std::cout << "SESSION_V2_APPROVAL_FIFO=PASS\nSESSION_V2_PERSISTENT_WORKER=PASS\n"
            << "SESSION_V2_C_D_READ_EXECUTE=PASS\nSESSION_V2_WORKSPACE_MUTATION=PASS\n"
            << "SESSION_V2_OUTSIDE_AND_CONFIG_MUTATION_DENIED=PASS\nSESSION_V2_TERMINAL_SURVIVES_SESSION_CLOSE=PASS\n"
            << "SESSION_V2_TERMINAL_POLICY_AND_STREAMING=PASS\nSESSION_V2_NATIVE_INTEGRATION=PASS\n";
        return true;
    }
    catch (...) {
        std::cout << "SESSION_V2_NATIVE_ERROR=" << json(sessions_v2::detail::exception_error(
            "session_v2_fixture", std::current_exception())).dump() << '\n';
        return false;
    }
}

int main()
{
    fs::path parent, root;
    struct fixture_cleanup { fs::path path, parent; bool created = false;
        ~fixture_cleanup() { if (created && path.parent_path() == parent) {
            std::error_code code; fs::remove_all(path, code);
            if (code) std::cerr << json(sessions_v2::Error{"sessions_v2_fixture", "cleanup", "system_error", code.message(),
                {{{"api", "std::filesystem::remove_all"}, {"path", utf8(path)},
                    {"code", code.value()}, {"category", code.category().name()}}}, {}}).dump() << '\n';
        } }
    } owned;
    try {
        parent = fs::canonical(fs::current_path());
        root = parent / ("hh_session_native_" + std::to_string(GetCurrentProcessId()) + "_" + std::to_string(GetTickCount64()));
        owned.path = root; owned.parent = parent;
        require(fs::create_directory(root), "Fixture already exists"); owned.created = true;
        const auto outside = root / "outside";
        require(fs::create_directory(outside), "Cannot create owned outside fixture");
        std::ofstream control(outside / "normal_control.txt"); control << "NORMAL_ACCOUNT_WRITE_OK";
        control.close(); require(bool(control), "Cannot seed outside control");
        return native_session_fixture(root, outside) ? 0 : 1;
    } catch (...) {
        std::cerr << json(sessions_v2::detail::exception_error("native_integration", std::current_exception())).dump() << '\n';
        return 1;
    }
}
