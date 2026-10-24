#include <mcp_runtime>
#include <account_sandbox>
#include <Windows.h>
#include <nlohmann/json.hpp>
#include <algorithm>
#include <chrono>
#include <cwctype>
#include <filesystem>
#include <iostream>
#include <limits>
#include <string>
#include <thread>

namespace mcp_runtime {
namespace {
using Json = nlohmann::json;

std::wstring wide(const std::string& text) {
    if (text.empty()) return {};
    if (text.size() > static_cast<std::size_t>((std::numeric_limits<int>::max)()))
        throw std::runtime_error("MCP argument exceeds the Windows encoding limit");
    const auto size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), nullptr, 0);
    if (!size) throw std::runtime_error("MCP argument is not valid UTF-8");
    std::wstring output(size, L'\0');
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), output.data(), size))
        throw std::runtime_error("MCP argument UTF-8 conversion failed");
    return output;
}

// Windows package managers commonly expose MCP servers as .cmd shims.
// Convert only those scripts to cmd.exe without allowing arbitrary shell
// operators in an argument supplied by MCP configuration.
void prepare_script(account_sandbox::native_request& run) {
    auto command = run.executable.wstring();
    auto extension = run.executable.extension().wstring();
    std::transform(extension.begin(), extension.end(), extension.begin(), ::towlower);
    if (extension.empty() && SearchPathW(nullptr, command.c_str(), L".exe", 0, nullptr, nullptr)) return;
    if (!extension.empty() && extension != L".cmd" && extension != L".bat") return;
    const auto* suffix = extension.empty() ? L".cmd" : nullptr;
    const auto required = SearchPathW(nullptr, command.c_str(), suffix, 0, nullptr, nullptr);
    if (!required) return;
    std::wstring script(required, L'\0');
    const auto written = SearchPathW(nullptr, command.c_str(), suffix, required, script.data(), nullptr);
    if (!written || written >= required) throw std::runtime_error("Unable to resolve MCP command script");
    script.resize(written);
    if (script.find_first_of(L"\"\r\n&|<>^%!") != std::wstring::npos)
        throw std::runtime_error("Unsafe MCP command script path");
    std::wstring invocation = L"\"" + script + L"\"";
    for (const auto& arg : run.arguments) {
        if (arg.find_first_of(L"\"\r\n&|<>^%!") != std::wstring::npos)
            throw std::runtime_error("Unsafe MCP command script argument");
        invocation += L" \"" + arg + L"\"";
    }
    wchar_t system[MAX_PATH]{};
    const auto length = GetSystemDirectoryW(system, MAX_PATH);
    if (!length || length >= MAX_PATH) throw std::runtime_error("Unable to locate Windows cmd.exe");
    run.executable = std::wstring(system) + L"\\cmd.exe";
    // cmd.exe does not use CRT argv escaping for /C. Spell the command line
    // explicitly, while CreateProcessW retains a fixed executable identity.
    run.windows_command_line = L"\"" + run.executable.wstring()
        + L"\" /D /V:OFF /S /C \"" + invocation + L"\"";
    run.arguments.clear();
}

struct Streams { HANDLE input; HANDLE output; HANDLE errors; };

account_sandbox::Result<std::optional<std::string>> input(void* raw, std::stop_token stop) {
    const auto handle = static_cast<Streams*>(raw)->input;
    for (;;) {
        if (stop.stop_requested()) return account_sandbox::Result<std::optional<std::string>>::success(std::nullopt);
        DWORD available = 0;
        if (!PeekNamedPipe(handle, nullptr, 0, nullptr, &available, nullptr)) {
            const auto code = GetLastError();
            if (code == ERROR_BROKEN_PIPE || code == ERROR_HANDLE_EOF)
                return account_sandbox::Result<std::optional<std::string>>::success(std::nullopt);
            return account_sandbox::Result<std::optional<std::string>>::failure(
                {"mcp_runtime", "sandbox_stdin", "win32_error", "PeekNamedPipe failed", {{{"code", code}}}, {}});
        }
        if (available) {
            char bytes[8192]; DWORD count = 0;
            if (!ReadFile(handle, bytes, (std::min)(available, DWORD(sizeof(bytes))), &count, nullptr))
                return account_sandbox::Result<std::optional<std::string>>::failure(
                    {"mcp_runtime", "sandbox_stdin", "win32_error", "ReadFile failed", {{{"code", GetLastError()}}}, {}});
            if (!count) return account_sandbox::Result<std::optional<std::string>>::success(std::nullopt);
            return account_sandbox::Result<std::optional<std::string>>::success(std::string(bytes, count));
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
}

account_sandbox::Result<void> output(void* raw, std::string_view data) {
    const auto handle = static_cast<Streams*>(raw)->output;
    while (!data.empty()) {
        DWORD written = 0;
        if (!WriteFile(handle, data.data(), static_cast<DWORD>((std::min)(data.size(), std::size_t(8192))), &written, nullptr) || !written)
            return account_sandbox::Result<void>::failure(
                {"mcp_runtime", "sandbox_stdout", "win32_error", "WriteFile failed", {{{"code", GetLastError()}}}, {}});
        data.remove_prefix(written);
    }
    return account_sandbox::Result<void>::success();
}

std::string header(HANDLE input) {
    std::string line;
    // Only the trusted MCP Runtime sends this private launch header; the MCP
    // server receives subsequent raw stdin, never its bootstrap metadata.
    while (line.size() < 131072) {
        char ch; DWORD count = 0;
        if (!ReadFile(input, &ch, 1, &count, nullptr) || !count)
            throw std::runtime_error("MCP sandbox launch header was truncated");
        if (ch == '\n') return line;
        line.push_back(ch);
    }
    throw std::runtime_error("MCP sandbox launch header exceeds 128 KiB");
}
}

int stdio_sandbox(int argc, char** argv) {
    if (argc != 2 || std::string_view(argv[1]) != "--stdio-sandbox") return 2;
    try {
        Streams streams{GetStdHandle(STD_INPUT_HANDLE), GetStdHandle(STD_OUTPUT_HANDLE), GetStdHandle(STD_ERROR_HANDLE)};
        const auto request = Json::parse(header(streams.input));
        if (!request.is_object() || request.value("version", 0) != 1 || !request.contains("sandbox") || !request.contains("server"))
            throw std::runtime_error("Invalid MCP sandbox launch header");
        const auto& sandbox = request.at("sandbox");
        const auto& server = request.at("server");
        if (!sandbox.is_object() || !server.is_object()
            || !sandbox.contains("read_execute_roots") || !sandbox.at("read_execute_roots").is_array())
            throw std::runtime_error("Missing MCP sandbox policy");
        account_sandbox::native_request run;
        run.workspace = std::filesystem::u8path(sandbox.at("workspace").get<std::string>());
        run.read_only_paths.clear();
        for (const auto& root : sandbox.at("read_execute_roots"))
            run.read_only_paths.emplace_back(std::filesystem::u8path(root.get<std::string>()));
        if (sandbox.contains("deny_write_paths"))
            for (const auto& path : sandbox.at("deny_write_paths"))
                run.deny_write_paths.emplace_back(std::filesystem::u8path(path.get<std::string>()));
        const auto network = sandbox.at("network").get<std::string>();
        if (network == "none") run.network = account_sandbox::network_access::none;
        else if (network == "internet_client") run.network = account_sandbox::network_access::internet_client;
        else throw std::runtime_error("Unknown MCP sandbox network policy");
        run.executable = std::filesystem::u8path(server.at("command").get<std::string>());
        // A server's cwd is ordinary process configuration, not a repository
        // selection. An omitted cwd uses the caller's current directory.
        run.working_directory = server.contains("cwd") && server.at("cwd").is_string()
            ? std::filesystem::u8path(server.at("cwd").get<std::string>()) : std::filesystem::current_path();
        for (const auto& arg : server.at("args")) run.arguments.push_back(wide(arg.get<std::string>()));
        if (server.contains("env")) {
            if (!server.at("env").is_object()) throw std::runtime_error("Invalid MCP environment configuration");
            for (auto it = server.at("env").begin(); it != server.at("env").end(); ++it) {
                if (!it.value().is_string()) throw std::runtime_error("MCP environment values must be strings");
                run.environment_overrides.emplace(wide(it.key()), wide(it.value().get<std::string>()));
            }
        }
        prepare_script(run);
        run.stdin_source = {&streams, &input};
        run.stdout_sink = {&streams, &output};
        Streams diagnostics{streams.input, streams.errors, streams.errors};
        run.stderr_sink = {&diagnostics, &output};
        run.timeout_ms = (std::numeric_limits<std::uint32_t>::max)();
        auto completed = account_sandbox::run_native(run);
        if (completed.error) {
            std::cerr << Json(*completed.error).dump() << '\n';
            return 1;
        }
        return completed.exit_code == 0 ? 0 : 1;
    } catch (const std::exception& failure) {
        std::cerr << Json{{"source", "mcp_runtime"}, {"operation", "stdio_sandbox"},
            {"type", "exception"}, {"message", failure.what()}, {"data", Json::array()}, {"causes", Json::array()}}.dump() << '\n';
        return 1;
    }
}
}
