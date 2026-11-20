#include <account_sandbox>
#include <nlohmann/json.hpp>
#include <Windows.h>
#include <algorithm>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <filesystem>
#include <iostream>
#include <limits>
#include <mutex>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace
{
    using json = nlohmann::json;
    using Path = std::filesystem::path;
    std::mutex stream_mutex;

    std::wstring wide(std::string_view text)
    {
        if (text.empty()) return {};
        if (text.size() > static_cast<std::size_t>((std::numeric_limits<int>::max)()))
            throw std::invalid_argument("UTF-8 argument too large");
        auto length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(),
            static_cast<int>(text.size()), nullptr, 0);
        if (!length) throw std::invalid_argument("Invalid UTF-8 argument");
        std::wstring buffer(static_cast<std::size_t>(length), L'\0');
        if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(),
            static_cast<int>(text.size()), buffer.data(), length))
            throw std::invalid_argument("UTF-8 conversion failed");
        return buffer;
    }

    Path path(const std::string& text) { return Path(wide(text)); }

    account_sandbox::Result<std::optional<std::string>> source_read(void*, std::stop_token)
    {
        std::string line;
        if (!std::getline(std::cin, line))
            return account_sandbox::Result<std::optional<std::string>>::success(std::nullopt);
        return account_sandbox::Result<std::optional<std::string>>::success(
            std::make_optional(std::move(line) + "\n"));
    }

    account_sandbox::Result<void> write_stdout(void*, std::string_view value)
    {
        std::lock_guard lock(stream_mutex);
        std::cout.write(value.data(), static_cast<std::streamsize>(value.size()));
        std::cout.flush();
        if (!std::cout) return account_sandbox::Result<void>::failure(
            {"native_mcp", "stdout", "io_error", "Failed to write bridge stdout", {}, {}});
        return account_sandbox::Result<void>::success();
    }

    account_sandbox::Result<void> write_stderr(void*, std::string_view value)
    {
        std::lock_guard lock(stream_mutex);
        std::cerr.write(value.data(), static_cast<std::streamsize>(value.size()));
        std::cerr.flush();
        return account_sandbox::Result<void>::success();
    }

    // Non-interactive native PSEC calls must explicitly request stdio capture.
    // Without sinks account_sandbox writes to sandbox_output.txt instead,
    // leaving TerminalRun(pty=false) with an empty result even after exit 0.
    struct CapturedOutput
    {
        std::mutex mutex;
        std::string out;
        std::string err;
        static constexpr std::size_t max_bytes = 16 * 1024 * 1024;

        static account_sandbox::Result<void> append(
            void* context, std::string_view value, bool error)
        {
            auto& self = *static_cast<CapturedOutput*>(context);
            std::lock_guard lock(self.mutex);
            auto& output = error ? self.err : self.out;
            if (value.size() > max_bytes - output.size())
                return account_sandbox::Result<void>::failure({
                    "native_mcp", "capture_output", "size_limit",
                    "Native stdout/stderr exceeded the 16 MiB capture limit", {}, {}});
            output.append(value);
            return account_sandbox::Result<void>::success();
        }
        static account_sandbox::Result<void> stdout_write(
            void* context, std::string_view value)
        {
            return append(context, value, false);
        }
        static account_sandbox::Result<void> stderr_write(
            void* context, std::string_view value)
        {
            return append(context, value, true);
        }
    };

    // The native session's ConPTY contract uses independent input/control
    // sources. A single reader owns stdin and separates the two streams; two
    // callbacks must never compete to read one pipe.
    struct TerminalBridge
    {
        std::mutex mutex;
        std::condition_variable_any wake;
        std::deque<std::string> input;
        std::deque<account_sandbox::terminal_control> control;
        bool closed = false;
        std::jthread reader;

        void start()
        {
            reader = std::jthread([this](std::stop_token stop) {
                HANDLE incoming = GetStdHandle(STD_INPUT_HANDLE);
                std::string pending;
                while (!stop.stop_requested())
                {
                    DWORD available = 0;
                    if (!PeekNamedPipe(incoming, nullptr, 0, nullptr, &available, nullptr)) break;
                    if (available == 0)
                    {
                        std::this_thread::sleep_for(std::chrono::milliseconds(15));
                        continue;
                    }
                    char bytes[8192];
                    DWORD got = 0;
                    if (!ReadFile(incoming, bytes, (std::min)(available, DWORD(sizeof(bytes))), &got, nullptr)
                        || got == 0) break;
                    pending.append(bytes, got);
                    if (pending.size() > 1024 * 1024) break;
                    std::size_t pos;
                    while ((pos = pending.find('\n')) != std::string::npos)
                    {
                        auto frame = pending.substr(0, pos);
                        pending.erase(0, pos + 1);
                        try
                        {
                            const auto message = json::parse(frame);
                            std::lock_guard lock(mutex);
                            if (message.contains("text") && message.at("text").is_string())
                                input.push_back(message.at("text").get<std::string>());
                            else if (message.value("kill", false))
                                control.push_back({account_sandbox::terminal_control_kind::kill, {0, 0}});
                            else if (message.contains("resize"))
                            {
                                const auto size = message.at("resize");
                                const int columns = size.at("columns").get<int>();
                                const int rows = size.at("rows").get<int>();
                                if (columns < 1 || columns > 1000 || rows < 1 || rows > 1000)
                                    throw std::invalid_argument("Invalid PTY size");
                                control.push_back({account_sandbox::terminal_control_kind::resize,
                                    {static_cast<std::uint16_t>(columns),
                                     static_cast<std::uint16_t>(rows)}});
                            }
                        }
                        catch (const std::exception& error)
                        {
                            std::lock_guard lock(stream_mutex);
                            std::cerr << json({{"event", "invalid_terminal_frame"},
                                {"message", error.what()}}).dump() << '\n';
                        }
                        wake.notify_all();
                    }
                }
                { std::lock_guard lock(mutex); closed = true; }
                wake.notify_all();
            });
        }

        static account_sandbox::Result<std::optional<std::string>> next_input(
            void* raw, std::stop_token stop)
        {
            auto& self = *static_cast<TerminalBridge*>(raw);
            std::unique_lock lock(self.mutex);
            self.wake.wait(lock, stop, [&] { return self.closed || !self.input.empty(); });
            if (stop.stop_requested() || self.input.empty())
                return account_sandbox::Result<std::optional<std::string>>::success({});
            auto text = std::move(self.input.front());
            self.input.pop_front();
            return account_sandbox::Result<std::optional<std::string>>::success(
                std::make_optional(std::move(text)));
        }

        static account_sandbox::Result<std::optional<account_sandbox::terminal_control>> next_control(
            void* raw, std::stop_token stop)
        {
            auto& self = *static_cast<TerminalBridge*>(raw);
            std::unique_lock lock(self.mutex);
            self.wake.wait(lock, stop, [&] { return self.closed || !self.control.empty(); });
            if (stop.stop_requested() || self.control.empty())
                return account_sandbox::Result<std::optional<account_sandbox::terminal_control>>::success({});
            auto command = self.control.front();
            self.control.pop_front();
            return account_sandbox::Result<std::optional<account_sandbox::terminal_control>>::success(
                std::make_optional(command));
        }

        static account_sandbox::Result<void> on_start(void*, std::uint32_t pid)
        {
            std::lock_guard lock(stream_mutex);
            std::cerr << json({{"event", "terminal_started"}, {"pid", pid}}).dump() << '\n';
            std::cerr.flush();
            return account_sandbox::Result<void>::success();
        }

        static account_sandbox::Result<void> on_control(
            void*, account_sandbox::Result<void>&& result)
        {
            std::lock_guard lock(stream_mutex);
            std::cerr << json({{"event", "terminal_control"},
                {"ok", !result.error}, {"error",
                    result.error ? json(*result.error) : json(nullptr)}}).dump() << '\n';
            std::cerr.flush();
            return account_sandbox::Result<void>::success();
        }
    };

    account_sandbox::native_request make_request(const json& input)
    {
        account_sandbox::native_request request;
        request.workspace = path(input.at("workspace").get<std::string>());
        request.working_directory = input.contains("cwd")
            ? path(input.at("cwd").get<std::string>()) : request.workspace;
        request.executable = path(input.at("executable").get<std::string>());
        if (input.contains("terminal_launcher") && input.at("terminal_launcher").is_string()
            && !input.at("terminal_launcher").get<std::string>().empty())
            request.terminal_launcher = path(input.at("terminal_launcher").get<std::string>());
        for (const auto& arg : input.at("args"))
            request.arguments.push_back(wide(arg.get<std::string>()));
        for (const auto& root : input.at("read_roots"))
            request.read_only_paths.push_back(path(root.get<std::string>()));
        for (const auto& [key, value] : input.value("env", json::object()).items())
            request.environment_overrides[wide(key)] = wide(value.get<std::string>());
        request.network = input.value("network", "none") == "internet_client"
            ? account_sandbox::network_access::internet_client
            : account_sandbox::network_access::none;
        request.host_loopback = input.value("host_loopback", false);
        request.workspace_read_only = input.value("read_only", false);
        const auto mode = request.workspace_read_only
            ? account_sandbox::filesystem_access::read_only
            : account_sandbox::filesystem_access::read_write;
        auto configured = account_sandbox::configure_filesystem_permissions(
            request, {{request.workspace, mode}});
        if (configured.error) throw account_sandbox::ErrorException(std::move(*configured.error));
        for (const auto& grant : input.value("grants", json::array())) {
            auto result = account_sandbox::grant_write(request, path(grant.get<std::string>()));
            if (result.error) throw account_sandbox::ErrorException(std::move(*result.error));
        }
        const auto timeout = input.value("timeout_ms", 30000);
        if (timeout < 1 || timeout > 420000)
            throw std::invalid_argument("timeout_ms is out of range");
        request.timeout_ms = static_cast<std::uint32_t>(timeout);
        request.stdin_data = input.value("stdin", std::string());
        return request;
    }

    json failure(std::string_view operation, std::string_view message)
    {
        return {{"ok", false}, {"error", {
            {"source", "native_mcp"}, {"operation", operation}, {"type", "execution_error"},
            {"message", message}, {"data", json::array()}, {"causes", json::array()}
        }}};
    }
}

int main()
{
    try {
        std::string first;
        if (!std::getline(std::cin, first)) return 2;
        const auto input = json::parse(first);
        const auto kind = input.at("kind").get<std::string>();
        auto request = make_request(input);
        if (kind == "terminal") {
            TerminalBridge bridge;
            request.timeout_ms = (std::numeric_limits<std::uint32_t>::max)();
            request.terminal.emplace();
            const auto columns = input.value("columns", 120);
            const auto rows = input.value("rows", 30);
            if (columns < 1 || columns > 1000 || rows < 1 || rows > 1000)
                throw std::invalid_argument("Invalid initial PTY size");
            request.terminal->size = {static_cast<std::uint16_t>(columns),
                static_cast<std::uint16_t>(rows)};
            request.terminal->started = {nullptr, &TerminalBridge::on_start};
            request.terminal->control_source = {&bridge, &TerminalBridge::next_control};
            request.terminal->control_sink = {&bridge, &TerminalBridge::on_control};
            request.stdin_source = {&bridge, &TerminalBridge::next_input};
            request.stdout_sink = {nullptr, &write_stdout};
            request.stdin_data.clear();
            bridge.start();
            const auto result = account_sandbox::run_native(request);
            bridge.reader.request_stop();
            bridge.wake.notify_all();
            if (result.error) {
                std::cerr << json(*result.error).dump() << '\n';
                return 1;
            }
            return result.exit_code == 0 ? 0 : 1;
        }
        if (kind == "bridge") {
            request.timeout_ms = (std::numeric_limits<std::uint32_t>::max)();
            request.stdin_source = {nullptr, &source_read};
            request.stdout_sink = {nullptr, &write_stdout};
            request.stderr_sink = {nullptr, &write_stderr};
            request.stdin_data.clear();
            const auto result = account_sandbox::run_native(request);
            if (result.error) {
                std::cerr << json(*result.error).dump() << '\n';
                return 1;
            }
            return result.exit_code == 0 ? 0 : 1;
        }
        if (kind == "validate_grant") {
            std::cout << json({{"ok", true}}).dump() << std::endl;
            return 0;
        }
        if (kind != "run") throw std::invalid_argument("Invalid native MCP runner kind");
        CapturedOutput captured;
        request.stdout_sink = {&captured, &CapturedOutput::stdout_write};
        request.stderr_sink = {&captured, &CapturedOutput::stderr_write};
        const auto result = account_sandbox::run_native(request);
        const json output = {{"ok", static_cast<bool>(result)}, {"started", result.started},
            {"exit_code", result.exit_code}, {"stdout", captured.out}, {"stderr", captured.err},
            {"error", result.error ? json(*result.error) : json(nullptr)}};
        std::cout << output.dump() << std::endl;
        return 0;
    } catch (const account_sandbox::ErrorException& cause) {
        std::cout << json({{"ok", false}, {"error", cause.error()}}).dump() << std::endl;
        return 1;
    } catch (const std::exception& cause) {
        std::cout << failure("run", cause.what()).dump() << std::endl;
        return 1;
    }
}
