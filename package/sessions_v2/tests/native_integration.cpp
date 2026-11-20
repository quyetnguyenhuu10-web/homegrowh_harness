#include "event_port_fixture.h"
#include <session_v2>
#include <session_request.contract.h>
#include <session/runtime_requirements.h>
#include <tool/terminal/registry.h>
#include <error/error.shared_leaf.h>
#include <error/error.shared_leaf.h>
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
void require(bool ok, const char* message)
{
    if (!ok)
        throw std::runtime_error(message);
}
json single_command(const json& batch)
{
    require(batch.value("batch", false) && batch.at("requested") == 1 && batch.at("commands").size() == 1,
            "TerminalRun did not report its one-command batch");
    return batch.at("commands").at(0);
}
std::string utf8(const fs::path& path)
{
    const auto text = path.u8string();
    return {text.begin(), text.end()};
}
json read_json(const fs::path& path)
{
    std::ifstream file(path);
    require(bool(file), "Cannot open JSON fixture");
    return json::parse(file);
}
struct Collector
{
    std::string name_;
    event_port::Registration registration;
    std::vector<event_port::EventPtr> events;
    std::exception_ptr failure;
    std::jthread reader;
    explicit Collector(std::string name)
        : name_(std::move(name)),
          registration(sessions_v2::detail::checked_port(test_event_port(), event_port::Register{name_, {}})),
          reader(
              [this]
              {
                  try
                  {
                      for (;;)
                      {
                          auto event = sessions_v2::detail::checked_port(test_event_port(), event_port::Read{registration});
                          if (!event || event->type == "fixture_complete")
                              break;
                          events.push_back(std::move(event));
                      }
                  }
                  catch (...)
                  {
                      failure = std::current_exception();
                  }
              })
    {
    }
    ~Collector()
    {
        (void)event_port::port(event_port::Close{registration});
        if (reader.joinable())
            reader.join();
    }
    void finish()
    {
        if (reader.joinable())
        {
            sessions_v2::detail::checked_port(test_event_port(),
                event_port::Emit{name_, event_port::Level::info, "fixture_complete", {}, {}});
            reader.join();
        }
        sessions_v2::detail::checked_port(test_event_port(), event_port::Close{registration});
        if (failure)
            std::rethrow_exception(failure);
    }
};
std::set<DWORD> worker_pids()
{
    HANDLE raw = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (raw == INVALID_HANDLE_VALUE)
        throw sessions_v2::ErrorException(
            {"sessions_v2_fixture",
             "CreateToolhelp32Snapshot",
             "system_error",
             "Process snapshot failed",
             {{{"api", "CreateToolhelp32Snapshot"}, {"code", GetLastError()}, {"category", "win32"}}},
             {}});
    struct snapshot
    {
        HANDLE value;
        ~snapshot()
        {
            if (!CloseHandle(value))
                std::cerr << json(sessions_v2::Error{"sessions_v2_fixture",
                                                     "cleanup",
                                                     "system_error",
                                                     "CloseHandle failed",
                                                     {{{"api", "CloseHandle"},
                                                       {"code", GetLastError()},
                                                       {"category", "win32"}}},
                                                     {}})
                                 .dump()
                          << '\n';
        }
    } owned{raw};
    PROCESSENTRY32W entry{};
    entry.dwSize = sizeof(entry);
    std::set<DWORD> workers;
    BOOL found = Process32FirstW(raw, &entry);
    while (found)
    {
        if (entry.th32ParentProcessID == GetCurrentProcessId() &&
            _wcsicmp(entry.szExeFile, L"homegrowth_harness.exe") == 0)
            workers.insert(entry.th32ProcessID);
        found = Process32NextW(raw, &entry);
    }
    const DWORD code = GetLastError();
    if (code != ERROR_NO_MORE_FILES)
        throw sessions_v2::ErrorException(
            {"sessions_v2_fixture",
             "Process32NextW",
             "system_error",
             "Process snapshot enumeration failed",
             {{{"api", "Process32NextW"}, {"code", code}, {"category", "win32"}}},
             {}});
    return workers;
}
void require_combined_image(DWORD pid)
{
    HANDLE raw = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!raw)
        throw sessions_v2::ErrorException({"sessions_v2_fixture",
                                           "OpenProcess",
                                           "system_error",
                                           "Cannot query native worker image",
                                           {{{"pid", pid}, {"code", GetLastError()}, {"category", "win32"}}},
                                           {}});
    struct process_handle
    {
        HANDLE value;
        ~process_handle() { CloseHandle(value); }
    } owned{raw};
    std::wstring image(32768, L'\0');
    DWORD length = static_cast<DWORD>(image.size());
    if (!QueryFullProcessImageNameW(raw, 0, image.data(), &length))
        throw sessions_v2::ErrorException({"sessions_v2_fixture",
                                           "QueryFullProcessImageNameW",
                                           "system_error",
                                           "Cannot inspect native worker image",
                                           {{{"pid", pid}, {"code", GetLastError()}, {"category", "win32"}}},
                                           {}});
    image.resize(length);
    require(_wcsicmp(fs::canonical(image).c_str(), fs::canonical(HH_TOOL_RUNTIME_FILE).c_str()) == 0,
            "Tool worker PID does not use the combined native executable");
    std::cout << "SESSION_V2_CHILD_IMAGE_PASS pid=" << pid << " executable=" << utf8(image) << '\n';
}
json tool_call(std::string id, std::string command)
{
    const bool powershell_repro = GetEnvironmentVariableW(L"HH_SESSION_POWERSHELL_REPRO", nullptr, 0) != 0;
    return {{"id", std::move(id)},
            {"type", "function"},
            {"function",
             {{"name", "Shell"},
              {"arguments", json{{"command", std::move(command)},
                                 {"description", "Session V2 permission test"},
                                 {"shell", powershell_repro ? "powershell" : "cmd"}}
                                .dump()}}}};
}
void await_fixture(const std::function<bool()>& ready, const char* message)
{
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(20);
    while (!ready())
    {
        if (std::chrono::steady_clock::now() >= deadline)
            throw sessions_v2::ErrorException(
                {"sessions_v2_fixture", "wait", "timeout", message, {{{"timeout_ms", 20000}}}, {}});
        std::this_thread::sleep_for(std::chrono::milliseconds(20));
    }
}
} // namespace

// Mock only provider I/O. All Session stages, approval and native ToolWorker,
// PSEC, tool_runtime, Shell and Node below use production implementations.
namespace sessions_v2
{
CompactionResult compact_history(const std::string&, TransportProvider, const std::string&,
                                 const std::string&, std::string_view, const nlohmann::json&, EventSink,
                                 const nlohmann::json&, const nlohmann::json&, std::string_view)
{
    throw std::runtime_error("Unexpected compaction in permission fixture");
}
CompactionResult request(const std::string&, TransportProvider, const std::string&, const std::string&,
                         std::string_view, std::string_view, const nlohmann::json&, const nlohmann::json&,
                         bool, const nlohmann::json&, EventSink response, EventSink, CompactionResponse*,
                         const std::function<void(const nlohmann::json&)>& on_messages, const nlohmann::json&,
                         const nlohmann::json&, const std::filesystem::path&, bool, std::string_view, bool,
                         detail::RequestDispatch*)
{
    if (on_messages)
        on_messages(json::array({{{"role", "user"}, {"content", "permission fixture"}}}));
    json calls = model_calls;
    for (std::size_t i = 0; i < calls.size(); ++i)
        calls[i]["index"] = i;
    auto event =
        json{{"choices", json::array({{{"index", 0}, {"delta", {{"tool_calls", std::move(calls)}}}}})}}
            .dump();
    auto sent = response.on_event(response.context, std::move(event));
    if (sent.error)
        throw ErrorException(std::move(*sent.error));
    auto done = response.on_finished(response.context);
    if (done.error)
        throw ErrorException(std::move(*done.error));
    return {json::array(), json{{"context", 10}, {"completion", 8}, {"prompt", 2}, {"total", 10}}};
}
} // namespace sessions_v2

bool native_session_fixture(const std::filesystem::path& root, const std::filesystem::path& outside)
{
    try
    {
        const auto workspace = root / "SESSION_V2";
        fs::create_directory(workspace);
        const auto policy =
            workspace / "runtimev2.toml"; // Exercise a RO carveout inside the writable workspace.
        std::ofstream settings(policy);
        settings << "version=2\n[permissions]\nread_execute_roots=['C:/','D:/"
                    "']\nnetwork_access=['none','internet_client']\n[runtime]\n"
                 << "tool_runtime_executable={path='" << HH_TOOL_RUNTIME_FILE
                 << "',arguments=['--','tool_runtime']}\n"
                 << "terminal_runtime_executable={path='" << HH_TOOL_RUNTIME_FILE
                 << "',arguments=['--','terminal_runtime_v2']}\n"
                 << "native_terminal_launcher_executable={path='" << HH_TOOL_RUNTIME_FILE
                 << "',arguments=[]}\n"
                 << "node_executable={path='" << HH_NODE_FILE << "'}\n"
                 << "edit_file_executable={path='" << HH_EDIT_FILE << "',arguments=['--','edit_file']}\n"
                 << "tool_host={path='" << HH_TOOL_HOST << "'}\n[runtime.native_tools]\n"
                 << "Shell={path='" << HH_SHELL_FILE << "',arguments=['--','shell_tool']}\n";
        settings.close();
        require(bool(settings), "Cannot write runtimev2 fixture");
        std::ofstream script(workspace / "probe.cjs");
        script
            << R"JS(const fs=require('fs'),p=require('path'),cp=require('child_process'),assert=require('assert');
const outside=process.argv[2],policy=process.argv[3];
assert.equal(fs.readFileSync(p.join(outside,'normal_control.txt'),'utf8'),'NORMAL_ACCOUNT_WRITE_OK');
// Session's generic native grant applies to a narrowly selected directory,
// without depending on the next model tool name or tool index.
fs.writeFileSync(p.join(outside,'approved','session-grant.txt'),'WRITE_GRANT_PASS');
assert.equal(fs.readFileSync(p.join(outside,'approved','session-grant.txt'),'utf8'),'WRITE_GRANT_PASS');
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
        script.close();
        require(bool(script), "Cannot write permission script");
        const bool overlap_grant_test =
            GetEnvironmentVariableW(L"HH_SESSION_OVERLAP_GRANT_TEST", nullptr, 0) != 0;
        const auto protected_parent = workspace / "overlap-readonly";
        const auto writable_child = protected_parent / "approved-child";
        if (overlap_grant_test)
        {
            fs::create_directories(writable_child);
            std::ofstream before(workspace / "overlap-before.cjs");
            before << R"JS(const fs=require('fs'),p=require('path');
for(const file of ['overlap-readonly/before-parent.txt','overlap-readonly/approved-child/before-child.txt']) {
let denied=false;try{fs.writeFileSync(file,'BAD')}catch(e){denied=['EPERM','EACCES'].includes(e.code)}
if(!denied)throw Error('Pre-grant access was not denied: '+file)
}
fs.writeFileSync('overlap-before-pass.txt','PASS');)JS";
            std::ofstream after(workspace / "overlap-after.cjs");
            after << R"JS(const fs=require('fs');
fs.writeFileSync('overlap-readonly/approved-child/after-child.txt','APPROVED');
let denied=false;try{fs.writeFileSync('overlap-readonly/after-parent.txt','BAD')}
catch(e){denied=['EPERM','EACCES'].includes(e.code)}
if(!denied)throw Error('Read-only parent lost protection')
fs.writeFileSync('overlap-after-pass.txt','PASS');)JS";
            before.close();
            after.close();
            require(bool(before) && bool(after), "Cannot write overlap fixtures");
        }
        const auto quote = [](const fs::path& path) { return "\"" + utf8(path) + "\""; };
        const bool access_tool_test =
            GetEnvironmentVariableW(L"HH_SESSION_ACCESS_TOOL_TEST", nullptr, 0) != 0;
        if (access_tool_test)
        {
            std::ofstream before(workspace / "before-grant.cjs");
            before << R"JS(const fs=require('fs'),p=require('path'),dir=process.argv[2];
try{fs.writeFileSync(p.join(dir,'before.txt'),'UNEXPECTED_WRITE');process.exit(3)}
catch(e){if(e.code!=='EACCES'&&e.code!=='EPERM')throw e;
fs.writeFileSync('before-denied.txt','BEFORE_DENIED');})JS";
            std::ofstream after(workspace / "after-grant.cjs");
            after << R"JS(const fs=require('fs'),p=require('path'),dir=process.argv[2];
fs.writeFileSync(p.join(dir,'after.txt'),'AFTER_GRANTED');
fs.writeFileSync('after-pass.txt','AFTER_GRANTED');)JS";
            before.close();
            after.close();
        }
        model_calls =
            json::array({tool_call("v2-first", "node probe.cjs " + quote(outside) + " " + quote(policy)),
                         tool_call("v2-second", "echo SECOND>v2-second.txt")});
        const bool powershell_repro =
            GetEnvironmentVariableW(L"HH_SESSION_POWERSHELL_REPRO", nullptr, 0) != 0;
        if (powershell_repro)
        {
            const std::string original =
                R"PS(Write-Output 'PYTHON'; py -0p 2>&1; python --version 2>&1; Write-Output 'REPO_DATA'; Get-ChildItem -LiteralPath 'D:\pdsprj-auto' -Directory | Select-Object -ExpandProperty Name; Get-ChildItem -LiteralPath 'D:\pdsprj-auto\tools\library' -Force | Select-Object Name,Length; Write-Output 'PROGRAM REGISTRY'; foreach($p in @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*')) {Get-ItemProperty $p -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match 'Proteus|Labcenter' } | Select-Object DisplayName,DisplayVersion,InstallLocation} ; Write-Output 'PDS CANDIDATES'; Get-ChildItem -Path 'C:\Program Files','C:\Program Files (x86)','D:\' -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'Proteus|Labcenter' } | Select-Object FullName; Write-Output 'PWSH'; Get-Command pwsh -ErrorAction SilentlyContinue | Select-Object Source)PS";
            std::string command = original;
            if (GetEnvironmentVariableW(L"HH_SESSION_POWERSHELL_PAD", nullptr, 0) != 0)
                command = "Write-Output '" + std::string(original.size() - 15, 'x') + "'";
            wchar_t override_command[8192]{};
            const DWORD override_length =
                GetEnvironmentVariableW(L"HH_SESSION_POWERSHELL_COMMAND", override_command,
                                        static_cast<DWORD>(std::size(override_command)));
            if (override_length > 0 && override_length < std::size(override_command))
            {
                command.clear();
                for (DWORD i = 0; i < override_length; ++i)
                    command.push_back(static_cast<char>(override_command[i]));
            }
            model_calls = json::array({tool_call("v2-first", command + "; node probe.cjs " + quote(outside) +
                                                                 " " + quote(policy))});
        }
        if (access_tool_test)
        {
            const auto access_call = [&](std::string id)
            {
                return json{{"id", std::move(id)},
                            {"type", "function"},
                            {"function",
                             {{"name", "RequestWorkspaceAccess"},
                              {"arguments", json{{"path", utf8(outside / "approved")}}.dump()}}}};
            };
            model_calls = json::array(
                {tool_call("before-grant", "node before-grant.cjs " + quote(outside)),
                 access_call("permission-denied"), access_call("permission-approved"),
                 tool_call("after-grant", "node after-grant.cjs " + quote(outside / "approved"))});
        }
        if (overlap_grant_test)
            model_calls = json::array({tool_call("overlap-before", "node overlap-before.cjs"),
                                       tool_call("overlap-after", "node overlap-after.cjs")});
        json definitions = json::array();
        for (const auto& tool : read_json(HH_TOOL_DEFINITIONS))
            if (tool.at("function").at("name") == "Shell")
                definitions.push_back(tool);
        if (definitions.empty())
            definitions.push_back(read_json("package/tools/src/shell/definition.json"));
        if (access_tool_test)
            definitions.push_back({{"type", "function"},
                                   {"function",
                                    {{"name", "RequestWorkspaceAccess"},
                                     {"parameters",
                                      {{"type", "object"},
                                       {"properties", {{"path", {{"type", "string"}}}}},
                                       {"required", {"path"}}}}}}});
        const auto owner_id = "native-fixture-" + std::to_string(GetCurrentProcessId());
        json input{{"protocol", {{"registry_path", HH_PROTOCOL_REGISTRY}}},
                   {"model",
                    {{"url", "https://api.openai.com/v1/chat/completions"},
                     {"id", "fixture"},
                     {"credential_signature", "provider-unused"}}},
                   {"conversation",
                    {{"history", json::array()},
                     {"current", {{"messages", json::array({{{"role", "user"}, {"content", "fixture"}}})}}},
                     {"compaction_prompt", ""},
                     {"terminal_owner_id", owner_id}}},
                   {"tools", {{"definitions", definitions}, {"result_timeout_ms", fixture_timeout_ms}}},
                   {"context", {{"limit_tokens", 1000000}, {"compact_threshold_tokens", 1000000}}},
                   {"runtime",
                    {{"workspace_path", utf8(workspace)},
                     {"runtime_path", utf8(policy)},
                     {"session_timeout_ms", -1},
                     {"network_access", "none"}}}};
        // The renderer always supplies workspace_read_only (false in RW modes).
        // Validate that BOTH values survive the strict native runtime parser
        // without allowing arbitrary new permission fields.
        input["runtime"]["workspace_read_only"] = false;
        if (overlap_grant_test)
            input["runtime"]["filesystem_permissions"] =
                json::array({{{"path", utf8(protected_parent)}, {"access", "read_only"}}});
        auto read_only_input = input;
        read_only_input["runtime"]["filesystem_permissions"] =
            json::array({{{"path", utf8(outside)}, {"access", "read_only"}}});
        read_only_input["runtime"]["workspace_read_only"] = true;
        const auto read_only_config = sessions_v2_runtime::parse_session_config(std::move(read_only_input));
        require(read_only_config.filesystem_permissions.size() == 1 &&
                    read_only_config.filesystem_permissions.front().path == outside &&
                    read_only_config.filesystem_permissions.front().access ==
                        account_sandbox::filesystem_access::read_only,
                "Native parser discarded the additional folder permission");
        require(read_only_config.workspace_read_only,
                "Native parser discarded the read-only workspace setting");
        auto invalid_runtime = input;
        invalid_runtime["runtime"]["write_anywhere"] = true;
        bool rejected_unknown_permission = false;
        try
        {
            (void)sessions_v2_runtime::parse_session_config(std::move(invalid_runtime));
        }
        catch (const sessions_v2::ErrorException& cause)
        {
            rejected_unknown_permission = cause.error().type == "configuration_error";
        }
        require(rejected_unknown_permission, "Native parser accepted an unknown runtime permission field");
        if (GetEnvironmentVariableW(L"HH_SESSION_CONFIG_PARSER_ONLY", nullptr, 0) != 0)
        {
            std::cout << "SESSION_V2_RUNTIME_FILESYSTEM_PERMISSIONS=PASS\n";
            return true;
        }
        Collector session_events("sessions_v2"), provider_events("provider");
        auto config = sessions_v2_runtime::parse_session_config(std::move(input));
        require(!config.workspace_read_only, "Native parser rejected workspace_read_only=false");
        auto session = sessions_v2::register_session(std::move(config));
        require(worker_pids().empty(), "Registration launched a tool");
        if (overlap_grant_test)
        {
            auto stage = sessions_v2::declare_request(session);
            const auto turn = sessions_v2::start_request(session, std::move(stage));
            (void)sessions_v2::wait_request(session);
            sessions_v2::approve_tool(session, turn, 0);
            require(fs::exists(workspace / "overlap-before-pass.txt") &&
                        !fs::exists(writable_child / "before-child.txt"),
                    "Read-only parent did not deny child writes before approval");
            // Root is already writable; requesting it again must be accepted.
            sessions_v2::grant_sandbox_write(session, workspace);
            sessions_v2::grant_sandbox_write(session, workspace);
            // The parent stays read-only, but a deeper child becomes writable.
            sessions_v2::grant_sandbox_write(session, writable_child);
            sessions_v2::grant_sandbox_write(session, writable_child);
            sessions_v2::approve_tool(session, turn, 1);
            require(fs::exists(workspace / "overlap-after-pass.txt") &&
                        fs::exists(writable_child / "after-child.txt") &&
                        !fs::exists(protected_parent / "after-parent.txt"),
                    "Overlapping grant failed to isolate the writable child");
            sessions_v2::complete_request(session, turn);
            (void)sessions_v2::close_session(std::move(session));
            session_events.finish();
            provider_events.finish();
            std::cout << "SESSION_V2_OVERLAP_DYNAMIC_WRITE_GRANT=PASS\n";
            return true;
        }
        if (access_tool_test)
        {
            auto stage = sessions_v2::declare_request(session);
            const auto turn = sessions_v2::start_request(session, std::move(stage));
            (void)sessions_v2::wait_request(session);
            sessions_v2::approve_tool(session, turn, 0);
            require(fs::exists(workspace / "before-denied.txt") && !fs::exists(outside / "before.txt"),
                    "Tool before consent wrote outside workspace");
            // Denied model tool cannot imply a grant by itself.
            sessions_v2::approve_tool(session, turn, 1);
            require(!fs::exists(outside / "approved" / "after.txt"),
                    "Denied access executed a later command");
            // Trusted Session API has no tool-index or name argument.
            sessions_v2::grant_sandbox_write(session, outside / "approved");
            sessions_v2::approve_tool(session, turn, 2);
            sessions_v2::approve_tool(session, turn, 3);
            require(fs::exists(workspace / "after-pass.txt") &&
                        fs::exists(outside / "approved" / "after.txt"),
                    "Tool after grant did not acquire PSEC access");
            sessions_v2::complete_request(session, turn);
            (void)sessions_v2::close_session(std::move(session));
            session_events.finish();
            provider_events.finish();
            bool denied = false, approved = false;
            for (const auto& event : session_events.events)
                if (event->type == "tool_result")
                {
                    const auto content =
                        json::parse(event->data.at("result").at("content").get<std::string>());
                    if (content.value("status", std::string{}) == "denied")
                        denied = true;
                    if (content.value("status", std::string{}) == "approved")
                        approved = true;
                }
            require(denied && approved, "Permission tool did not return both decisions to model");
            std::cout << "SESSION_V2_WORKSPACE_ACCESS_TOOL_ORDER=PASS\n";
            return true;
        }
        sessions_v2::grant_sandbox_write(session, outside / "approved");
        // Idempotent; a duplicated grant is not a second policy root.
        sessions_v2::grant_sandbox_write(session, outside / "approved");
        auto stage = sessions_v2::declare_request(session);
        auto turn = sessions_v2::start_request(session, std::move(stage));
        auto status = sessions_v2::wait_request(session);
        require(status.next_tool.has_value() && worker_pids().empty() &&
                    !fs::exists(workspace / "v2-first.txt"),
                "Tool executed before approval");
        try
        {
            sessions_v2::approve_tool(session, turn, 1);
            throw std::runtime_error("Out of order approval accepted");
        }
        catch (const sessions_v2::ErrorException& error)
        {
            require(error.error().type == "validation_error", "Wrong FIFO error");
        }
        require(!fs::exists(workspace / "v2-first.txt"), "Invalid approval executed a tool");
        sessions_v2::approve_tool(session, turn, 0);
        if (!fs::exists(workspace / "v2-first.txt") || fs::exists(workspace / "v2-second.txt"))
        {
            session_events.finish();
            provider_events.finish();
            for (const auto& event : session_events.events)
                if (event->type == "tool_result")
                    std::cout << "SESSION_V2_TOOL_RESULT=" << event->data.dump() << '\n';
            throw std::runtime_error("First approval scope failed");
        }
        if (powershell_repro)
        {
            (void)sessions_v2::wait_request(session);
            sessions_v2::complete_request(session, turn);
            (void)sessions_v2::close_session(std::move(session));
            session_events.finish();
            provider_events.finish();
            std::cout << "SESSION_V2_POWERSHELL_ORIGINAL_COMMAND_PASS\n";
            return true;
        }
        const auto first_worker = worker_pids();
        require(first_worker.size() == 1, "Persistent worker did not remain alive");
        require_combined_image(*first_worker.begin());
        sessions_v2::approve_tool(session, turn, 1);
        require(fs::exists(workspace / "v2-second.txt") && worker_pids() == first_worker,
                "Worker was replaced between tools");
        require(sessions_v2::wait_request(session).model_finished, "Provider did not finish");
        sessions_v2::complete_request(session, turn);
        // The provider tool loop continues into another Request within the
        // SAME Session. Its native broker stays alive across provider turns.
        require(worker_pids() == first_worker, "Worker was replaced at a provider Request boundary");
        model_calls = json::array();
        auto continuation = sessions_v2::declare_request(session);
        auto last_turn = sessions_v2::start_request(session, std::move(continuation));
        auto finished = sessions_v2::wait_request(session);
        require(finished.model_finished && !finished.next_tool.has_value(),
                "Mock final provider Request was not tool-free");
        sessions_v2::complete_request(session, last_turn);
        require(worker_pids().empty(), "Worker did not close at Session finish");
        if (GetEnvironmentVariableW(L"HH_SESSION_GRANT_ONLY", nullptr, 0) != 0)
        {
            (void)sessions_v2::close_session(std::move(session));
            session_events.finish();
            provider_events.finish();
            require(fs::exists(outside / "approved" / "session-grant.txt"),
                    "Generic Session API did not grant the selected external path");
            require(!fs::exists(outside / "v2-created.txt"),
                    "Grant unexpectedly allowed writing outside the selected directory");
            std::cout << "SESSION_V2_DYNAMIC_WRITE_GRANT=PASS\n";
            return true;
        }
        // A real native ConPTY must use PATH and the SAME policy, and remain
        // alive when its Session releases the persistent conversation owner.
        const auto native_runtime = sessions_v2::detail::load_runtime_requirements(policy);
        // This fixture's pinned Node path lives beneath the source checkout.
        // CMD /C receives a combined script from the launcher; keeping the
        // executable unquoted avoids its nested initial-quote parsing.
        const auto native_node = utf8(fs::path(HH_NODE_FILE));
        const auto conversation_db_path = workspace / "conversation-data";
        fs::create_directories(conversation_db_path);
        auto terminals = sessions_v2::detail::acquire_terminal_registry(test_event_port(),
            owner_id, workspace, native_runtime, fixture_timeout_ms, conversation_db_path);
        const auto address = terminals.get();
        const auto started = single_command(
            terminals->execute({{"operation", "terminal_run"},
                                {"executable", "cmd.exe"},
                                {"arguments", json::array({"/d", "/q"})},
                                {"working_directory", utf8(workspace)},
                                {"columns", 100},
                                {"rows", 28},
                                {"shell", "cmd"},
                                {"commands", json::array({"echo READY>terminal-ready.txt"})}}));
        const auto terminal_id = started.at("terminalId").get<std::string>();
        const auto owned_terminals = terminals->execute({{"operation", "terminal_list"}});
        require(owned_terminals.at("terminals").size() == 1 &&
                    owned_terminals.at("terminals").at(0).at("terminalId") == terminal_id,
                "TerminalList did not return the current conversation's terminal");
        auto foreign_terminals = sessions_v2::detail::acquire_terminal_registry(test_event_port(),
            owner_id + "-foreign", workspace, native_runtime, fixture_timeout_ms);
        require(foreign_terminals->execute({{"operation", "terminal_list"}}).at("terminals").empty(),
                "TerminalList exposed another conversation's terminal");
        const auto control = [&](const char* action, json data = {})
        {
            data["operation"] = "terminal_command";
            data["action"] = action;
            data["terminalId"] = terminal_id;
            return terminals->execute(data);
        };
        const auto run_existing = [&](std::string command)
        {
            return single_command(terminals->execute({{"operation", "terminal_run"},
                                                      {"terminalId", terminal_id},
                                                      {"commands", json::array({std::move(command)})}}));
        };
        try
        {
            await_fixture([&] { return fs::exists(workspace / "terminal-ready.txt"); },
                          "Native PTY shell could not run its initial command");
        }
        catch (...)
        {
            std::cout << "PTY_DIAGNOSTIC=" << control("status").dump() << '\n'
                      << "PTY_LOG_PATH=" << started.at("logPath") << '\n'
                      << std::flush;
            (void)run_existing("exit");
            throw;
        }
        (void)sessions_v2::close_session(std::move(session));
        terminals.reset();
        terminals = sessions_v2::detail::acquire_terminal_registry(test_event_port(), owner_id, workspace, native_runtime,
                                                                   fixture_timeout_ms, conversation_db_path);
        require(terminals.get() == address && control("status").at("terminalId") == terminal_id,
                "Terminal owner was replaced after Session release");
        require(terminals->execute({{"operation", "terminal_list"}}).at("terminals").at(0).at("terminalId") ==
                    terminal_id,
                "TerminalList lost a terminal across Sends/Session close");
        control("resize", {{"columns", 120}, {"rows", 32}});
        // The Session grant above applies to Session tools. An independently
        // created terminal retains its original sandbox policy when reused;
        // the Session's new external write grant must not escape that boundary.
        const auto permission_command =
            run_existing(native_node + " probe.cjs " + utf8(outside) + " " + utf8(policy));
        const auto permission_done = terminals->execute({{"operation", "terminal_command_await"},
                                                         {"terminalId", terminal_id},
                                                         {"commandId", permission_command.at("commandId")},
                                                         {"wait_ms", 15000}});
        std::ifstream denied_log(permission_command.at("logPath").get<std::string>(), std::ios::binary);
        const std::string denied_text((std::istreambuf_iterator<char>(denied_log)),
                                      std::istreambuf_iterator<char>());
        require(!permission_done.value("running", true) &&
                    permission_done.at("exitCode").is_number_integer() &&
                    permission_done.at("exitCode").get<int>() != 0 &&
                    denied_text.find("EPERM") != std::string::npos,
                "Reused terminal unexpectedly inherited Session external write access");
        const auto workspace_command = run_existing("echo V2_PERMISSIONS_PASS>terminal-permissions.txt");
        await_fixture([&] { return fs::exists(workspace / "terminal-permissions.txt"); },
                      "PTY workspace write was rejected");
        const auto workspace_done = terminals->execute({{"operation", "terminal_command_await"},
                                                        {"terminalId", terminal_id},
                                                        {"commandId", workspace_command.at("commandId")},
                                                        {"wait_ms", 15000}});
        require(!workspace_done.value("running", true) && workspace_done.at("exitCode") == 0,
                "Reused TerminalRun could not complete an authorized workspace write");
        (void)run_existing("exit");
        await_fixture([&] { return !control("status").at("running").get<bool>(); },
                      "PTY did not exit normally");
        const auto terminal_status = control("status");
        const auto exited_list = terminals->execute({{"operation", "terminal_list"}});
        require(exited_list.at("terminals").size() == 1 &&
                    exited_list.at("terminals").at(0).at("terminalId") == terminal_id &&
                    exited_list.at("terminals").at(0).at("running") == false,
                "TerminalList must retain exited terminal IDs");
        require(terminal_status.at("error").is_null() && terminal_status.at("exitCode") == 0,
                "PTY returned an error");
        const auto command_logs =
            terminals->execute({{"operation", "terminal_manager"}, {"terminalId", terminal_id}});
        bool saw_permissions = false;
        for (const auto& entry : command_logs.at("commands"))
        {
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
        sessions_v2::detail::TerminalRegistry kill_registry(test_event_port(), workspace, kill_runtime, fixture_timeout_ms, {},
                                                            conversation_db_path);
        const auto to_kill = single_command(kill_registry.execute(
            {{"operation", "terminal_run"},
             {"executable", "cmd.exe"},
             {"arguments", json::array({"/d", "/q"})},
             {"working_directory", utf8(workspace)},
             {"columns", 100},
             {"rows", 28},
             {"shell", "cmd"},
             {"commands",
              json::array({"powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 20"})}}));
        if (to_kill.value("running", false) != true ||
            to_kill.value("pidRole", std::string{}) != "native_terminal_launcher")
            throw std::runtime_error("TerminalRun did not identify its live launcher PID: " +
                                     to_kill.dump().substr(0, 1600));
        const DWORD kill_pid = to_kill.at("pid").get<DWORD>();
        HANDLE watched = OpenProcess(SYNCHRONIZE, FALSE, kill_pid);
        require(watched != nullptr, "Could not open owned native launcher PID for exit verification");
        struct watched_process
        {
            HANDLE value;
            ~watched_process() { CloseHandle(value); }
        } watched_owner{watched};
        const auto killed_state = kill_registry.execute({{"operation", "terminal_command"},
                                                         {"action", "kill"},
                                                         {"terminalId", to_kill.at("terminalId")}});
        require(killed_state.at("killed") == true && killed_state.at("running") == false &&
                    killed_state.at("status") == "killed" && killed_state.at("error").is_null(),
                "TerminalKill acknowledged before terminal completion or retained an error");
        require(WaitForSingleObject(watched, 0) == WAIT_OBJECT_0,
                "TerminalKill returned success while its launcher PID was alive");
        std::cout << "SESSION_V2_TERMINAL_KILL_PID_EXIT=PASS pid=" << kill_pid << '\n';
        session_events.finish();
        provider_events.finish();
        std::size_t results = 0;
        for (const auto& event : session_events.events)
            if (event->type == "tool_result")
            {
                ++results;
                const auto body = json::parse(event->data.at("result").at("content").get<std::string>());
                require(body.at("results").at(0).at("ok").get<bool>(), "Tool result was an error");
            }
        require(results == 2, "Missing tool result events");
        require(fs::exists(outside / "approved" / "session-grant.txt"),
                "Session API grant was not applied to the next PSEC ToolWorker");
        require(std::any_of(session_events.events.begin(), session_events.events.end(),
                            [](const auto& event) { return event->type == "terminal_output_delta"; }),
                "Missing live Terminal output events");
        std::cout << "SESSION_V2_APPROVAL_FIFO=PASS\nSESSION_V2_PERSISTENT_WORKER=PASS\n"
                  << "SESSION_V2_C_D_READ_EXECUTE=PASS\nSESSION_V2_WORKSPACE_MUTATION=PASS\n"
                  << "SESSION_V2_OUTSIDE_AND_CONFIG_MUTATION_DENIED=PASS\nSESSION_V2_DYNAMIC_WRITE_GRANT="
                     "PASS\nSESSION_V2_TERMINAL_SURVIVES_SESSION_CLOSE=PASS\n"
                  << "SESSION_V2_TERMINAL_POLICY_AND_STREAMING=PASS\nSESSION_V2_NATIVE_INTEGRATION=PASS\n";
        return true;
    }
    catch (...)
    {
        std::cout << "SESSION_V2_NATIVE_ERROR="
                  << json(
                         sessions_v2::detail::exception_error("session_v2_fixture", std::current_exception()))
                         .dump()
                  << '\n';
        return false;
    }
}

int main()
{
    fs::path parent, root;
    struct fixture_cleanup
    {
        fs::path path, parent;
        bool created = false;
        ~fixture_cleanup()
        {
            if (created && path.parent_path() == parent)
            {
                std::error_code code;
                fs::remove_all(path, code);
                if (code)
                    std::cerr << json(sessions_v2::Error{"sessions_v2_fixture",
                                                         "cleanup",
                                                         "system_error",
                                                         code.message(),
                                                         {{{"api", "std::filesystem::remove_all"},
                                                           {"path", utf8(path)},
                                                           {"code", code.value()},
                                                           {"category", code.category().name()}}},
                                                         {}})
                                     .dump()
                              << '\n';
            }
        }
    } owned;
    try
    {
        parent = fs::canonical(fs::current_path());
        root = parent / ("hh_session_native_" + std::to_string(GetCurrentProcessId()) + "_" +
                         std::to_string(GetTickCount64()));
        owned.path = root;
        owned.parent = parent;
        require(fs::create_directory(root), "Fixture already exists");
        owned.created = true;
        const auto outside = root / "outside";
        require(fs::create_directory(outside), "Cannot create owned outside fixture");
        require(fs::create_directory(outside / "approved"), "Cannot create approved write fixture");
        std::ofstream control(outside / "normal_control.txt");
        control << "NORMAL_ACCOUNT_WRITE_OK";
        control.close();
        require(bool(control), "Cannot seed outside control");
        return native_session_fixture(root, outside) ? 0 : 1;
    }
    catch (...)
    {
        std::cerr << json(
                         sessions_v2::detail::exception_error("native_integration", std::current_exception()))
                         .dump()
                  << '\n';
        return 1;
    }
}
