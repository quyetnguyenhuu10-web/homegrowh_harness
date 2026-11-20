#include <tool/process_request.h>
#include <session/runtime_requirements.h>
#include <error/error.shared_leaf.h>
#include <account_sandbox>
#include <Windows.h>
#include <fstream>
#include <iostream>
#include <sstream>
int wmain(int argc, wchar_t** argv)
{
    namespace fs = std::filesystem;
    if (argc != 2) return 2;
    fs::path parent;
    struct cleanup {
        fs::path path; bool created = false;
        ~cleanup() { if (created) { std::error_code code; fs::remove_all(path, code);
            if (code) std::cerr << nlohmann::json{{"source", "sessions_v2"}, {"operation", "command_runtime_probe_cleanup"},
                {"type", "system_error"}, {"message", code.message()}, {"data", nlohmann::json::array({{
                    {"api", "std::filesystem::remove_all"}, {"path", path.string()},
                    {"code", code.value()}, {"category", code.category().name()}}})},
                {"causes", nlohmann::json::array()}}.dump() << '\n'; } }
    } owned;
    try {
        parent = fs::canonical(fs::current_path()) / ("command_runtime_probe_" + std::to_string(GetCurrentProcessId()));
        owned.path = parent;
        auto runtime = sessions_v2::detail::load_runtime_requirements(argv[1]);
        if (!fs::create_directory(parent)) throw std::runtime_error("Command runtime fixture already exists");
        owned.created = true;
        fs::create_directory(parent / "workspace");
        bool passed = true;
        std::string last_output;
        const auto run = [&](const fs::path& name, const std::vector<std::string>& args, std::string initial_input = {}) {
            auto request = sessions_v2::detail::process_request(parent / "workspace", runtime, name,
                parent / "workspace", args, std::move(initial_input),
                &account_sandbox::configure_filesystem_permissions);
            request.startup_timeout_ms = 90000; request.timeout_ms = 120000;
            std::string output;
            request.stdout_sink = {&output, [](void* raw, std::string_view bytes) {
                static_cast<std::string*>(raw)->append(bytes); return account_sandbox::Result<void>::success();
            }};
            auto result = account_sandbox::run_native(request);
            last_output = output;
            std::cout << nlohmann::json{{"command", name.string()}, {"started", result.started},
                {"exit_code", result.exit_code}, {"stdout", output}, {"stderr", result.stderr_text},
                {"error", result.error ? nlohmann::json(*result.error) : nlohmann::json(nullptr)}}.dump() << '\n' << std::flush;
            return bool(result);
        };
        passed = run(L"node", {"--version"}) && passed;
        passed = run(L"node", {"-e", "const fs=require('fs'),assert=require('assert');assert.equal(fs.readFileSync(0,'utf8'),'NATIVE_STDIN\\n');console.log('NATIVE_STDIN_PASS')"}, "NATIVE_STDIN\n") && passed;
        const nlohmann::json definition{{"type", "function"}, {"function", {{"name", "TerminalStatus"},
            {"parameters", {{"type", "object"}, {"properties", {{"terminalId", {{"type", "string"}}}}}, {"required", {"terminalId"}}}}}}};
        const nlohmann::json call{{"id", "native-pipe-probe"}, {"type", "function"},
            {"function", {{"name", "TerminalStatus"}, {"arguments", "{\"terminalId\":\"term-00000000000000000000000000000000\"}"}}}};
        auto broker_input = nlohmann::json{{"mode", "stream"}, {"version", 1},
            {"settings_path", runtime.runtime_path.string()}, {"tool_definitions", nlohmann::json::array({definition})}}.dump() + "\n";
        broker_input += nlohmann::json{{"command_id", 1}, {"tool_call", call}}.dump() + "\n";
        auto second_call = call;
        second_call["id"] = "native-pipe-probe-2";
        broker_input += nlohmann::json{{"command_id", 2}, {"tool_call", second_call}}.dump() + "\n";
        passed = run(runtime.tool_runtime_executable, runtime.tool_runtime_arguments, std::move(broker_input)) && passed;
        std::istringstream packets(last_output);
        std::string line;
        for (int command_id = 1; command_id <= 2; ++command_id) {
            if (!std::getline(packets, line)) throw std::runtime_error("Native broker stream truncated");
            const auto broker_packet = nlohmann::json::parse(line);
            if (broker_packet.at("command_id") != command_id
                || broker_packet.at("tool_call").at("id") != (command_id == 1 ? "native-pipe-probe" : "native-pipe-probe-2")
                || !nlohmann::json::parse(broker_packet.at("result").at("content").get<std::string>())
                    .at("results").at(0).at("ok").get<bool>())
                throw std::runtime_error("Native broker did not preserve ordered command/result JSONL protocol");
        }
        if (std::getline(packets, line) && !line.empty())
            throw std::runtime_error("Native broker emitted unsolicited JSONL output");
        passed = run(L"python", {"-B", "-c",
            "import json,pathlib,sys,ctypes; from ctypes import wintypes; print(sys.version.split()[0]); print(json.dumps({'stdlib':'OK','cwd':str(pathlib.Path.cwd())})); "
            "k=ctypes.WinDLL('kernel32',use_last_error=True); k.OpenProcess.argtypes=[wintypes.DWORD,wintypes.BOOL,wintypes.DWORD]; k.OpenProcess.restype=wintypes.HANDLE; "
            "h=k.OpenProcess(0x28,False,int(sys.argv[1])); e=ctypes.get_last_error(); print(json.dumps({'parent_vm_write_handle':bool(h),'win32_code':e})); "
            "k.CloseHandle.argtypes=[wintypes.HANDLE]; k.CloseHandle(h) if h else None",
            std::to_string(GetCurrentProcessId())}) && passed;
        const auto outside = parent / "outside.txt";
        { std::ofstream file(outside); file << "OUTSIDE"; if (!file) throw std::runtime_error("Cannot seed owned outside fixture"); }
        passed = run(L"node", {"-e",
            "const fs=require('fs'),assert=require('assert');const p=process.argv[1];"
            "console.log(require('child_process').execFileSync('python',['--version'],{encoding:'utf8'}).trim());"
            "assert.equal(fs.readFileSync(p,'utf8'),'OUTSIDE');"
            "for(const f of [()=>fs.writeFileSync(p,'bad'),()=>fs.unlinkSync(p),()=>fs.renameSync(p,p+'.renamed'),()=>fs.writeFileSync(p+'.new','bad')]){let denied=false;try{f()}catch(e){assert(['EACCES','EPERM'].includes(e.code));denied=true}assert(denied)}"
            "fs.writeFileSync('inside.txt','OK');fs.renameSync('inside.txt','renamed.txt');fs.unlinkSync('renamed.txt');console.log('WORKSPACE_MUTATION_PASS OUTSIDE_WRITE_DELETE_DENIED');",
            outside.string()}) && passed;
        std::cout << "NAMED_NODE_PYTHON_NATIVE_RUNTIME=" << (passed ? "PASS" : "FAIL") << '\n';
        return passed ? 0 : 1;
    } catch (...) {
        std::cout << nlohmann::json(sessions_v2::detail::exception_error("command_runtime_probe", std::current_exception())).dump() << '\n';
        return 1;
    }
}
