#include "stdio_channel.h"

#include <algorithm>
#include <array>
#include <chrono>
#include <cwchar>
#include <cstring>
#include <stdexcept>
#include <thread>
#include <vector>

#ifdef _WIN32
#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <Windows.h>
#else
#include <cerrno>
#include <csignal>
#include <poll.h>
#include <pthread.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>
#endif

namespace mcp_client::detail
{
    namespace
    {
        constexpr std::size_t max_message_bytes = 8 * 1024 * 1024;

        Error failure(std::string operation, std::string type, std::string message,
            nlohmann::json::array_t data = {})
        {
            return {"mcp_client.stdio", std::move(operation), std::move(type),
                std::move(message), std::move(data), {}};
        }

        class StructuredFailure final : public std::exception
        {
        public:
            explicit StructuredFailure(Error error) : error_(std::move(error)) {}
            const char* what() const noexcept override { return error_.message.c_str(); }
            const Error& error() const noexcept { return error_; }
        private:
            Error error_;
        };

#ifdef _WIN32
        std::wstring utf16(const std::string& text)
        {
            if (text.empty()) return {};
            const auto size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
                text.data(), static_cast<int>(text.size()), nullptr, 0);
            if (size == 0) throw StructuredFailure(failure(
                "MultiByteToWideChar", "validation_error", "Invalid UTF-8 in stdio configuration",
                {{{"api", "MultiByteToWideChar"}, {"category", "win32"},
                    {"code", GetLastError()}}}));
            std::wstring out(static_cast<std::size_t>(size), L'\0');
            if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(),
                static_cast<int>(text.size()), out.data(), size))
                throw StructuredFailure(failure("MultiByteToWideChar", "validation_error",
                    "Invalid UTF-8 in stdio configuration",
                    {{{"api", "MultiByteToWideChar"}, {"category", "win32"},
                        {"code", GetLastError()}}}));
            return out;
        }

        // Quote CreateProcess argv using the Windows CRT command-line rules.
        std::wstring quote_arg(const std::wstring& arg)
        {
            if (!arg.empty() && arg.find_first_of(L" \t\n\v\"") == std::wstring::npos)
                return arg;
            std::wstring result = L"\"";
            std::size_t slashes = 0;
            for (const auto c : arg)
            {
                if (c == L'\\') { ++slashes; continue; }
                if (c == L'"') result.append(slashes * 2 + 1, L'\\');
                else result.append(slashes, L'\\');
                slashes = 0;
                result.push_back(c);
            }
            result.append(slashes * 2, L'\\');
            result.push_back(L'"');
            return result;
        }

        std::wstring resolve_script(const std::wstring& command)
        {
            const std::filesystem::path name(command);
            auto ext = name.extension().wstring();
            std::transform(ext.begin(), ext.end(), ext.begin(), ::towlower);
            // Prefer a native executable if both .exe and .cmd are on PATH.
            if (ext.empty())
            {
                if (SearchPathW(nullptr, command.c_str(), L".exe", 0, nullptr, nullptr))
                    return {};
            }
            else if (ext != L".cmd" && ext != L".bat") return {};
            const auto* suffix = ext.empty() ? L".cmd" : nullptr;
            const auto needed = SearchPathW(nullptr, command.c_str(), suffix, 0, nullptr, nullptr);
            if (!needed) return {};
            std::wstring result(needed, L'\0');
            const auto written = SearchPathW(nullptr, command.c_str(), suffix,
                needed, result.data(), nullptr);
            if (!written || written >= needed) return {};
            result.resize(written);
            return result;
        }

        std::wstring command_line(const ServerConfig& config)
        {
            const auto executable = utf16(config.command);
            const auto script = resolve_script(executable);
            if (script.empty())
            {
                std::wstring result = quote_arg(executable);
                for (const auto& arg : config.args) result += L" " + quote_arg(utf16(arg));
                return result;
            }
            // .cmd/.bat are Windows shell scripts, not PE executables. Run via
            // the OS cmd.exe, rejecting shell metacharacters in arguments so a
            // standard npx.cmd MCP configuration cannot inject extra commands.
            if (script.find_first_of(L"\"\r\n^%!") != std::wstring::npos)
                throw std::runtime_error("Unsafe path for Windows .cmd MCP server");
            wchar_t system_directory[MAX_PATH]{};
            const auto length = GetSystemDirectoryW(system_directory, MAX_PATH);
            if (!length || length >= MAX_PATH)
                throw StructuredFailure(failure("GetSystemDirectoryW", "system_error",
                    "Unable to locate Windows system directory",
                    {{{"api", "GetSystemDirectoryW"}, {"category", "win32"},
                        {"code", length ? ERROR_INSUFFICIENT_BUFFER : GetLastError()}}}));
            std::wstring invocation = L"\"" + script + L"\"";
            for (const auto& text : config.args)
            {
                const auto arg = utf16(text);
                if (arg.find_first_of(L"\"\r\n&|<>^%!") != std::wstring::npos)
                    throw std::runtime_error("Unsafe argument for Windows .cmd MCP server");
                invocation += L" \"" + arg + L"\"";
            }
            return quote_arg(std::wstring(system_directory) + L"\\cmd.exe")
                + L" /D /V:OFF /S /C \"" + invocation + L"\"";
        }
        void close_handle(HANDLE& handle)
        {
            if (handle && handle != INVALID_HANDLE_VALUE) CloseHandle(handle);
            handle = nullptr;
        }
        struct AutoHandle
        {
            HANDLE value = nullptr;
            ~AutoHandle() { close_handle(value); }
        };
#endif
    }

    Result<std::unique_ptr<StdioChannel>> StdioChannel::start(const ServerConfig& config)
    {
        auto channel = std::unique_ptr<StdioChannel>(new StdioChannel());
        channel->timeout_ms_ = config.timeout_ms;
#ifdef _WIN32
        AutoHandle child_input, child_output, parent_input, parent_output;
        SECURITY_ATTRIBUTES attributes{sizeof(attributes), nullptr, TRUE};
        if (!CreatePipe(&child_input.value, &parent_output.value, &attributes, 0))
        {
            const auto code = GetLastError();
            return Result<std::unique_ptr<StdioChannel>>::failure(
                failure("CreatePipe", "system_error", "Unable to create MCP stdio pipes",
                    {{{"api", "CreatePipe"}, {"category", "win32"},
                        {"code", code}, {"direction", "stdin"}}}));
        }
        if (!CreatePipe(&parent_input.value, &child_output.value, &attributes, 0))
        {
            const auto code = GetLastError();
            return Result<std::unique_ptr<StdioChannel>>::failure(
                failure("CreatePipe", "system_error", "Unable to create MCP stdio pipes",
                    {{{"api", "CreatePipe"}, {"category", "win32"},
                        {"code", code}, {"direction", "stdout"}}}));
        }
        if (!SetHandleInformation(parent_input.value, HANDLE_FLAG_INHERIT, 0))
        {
            const auto code = GetLastError();
            return Result<std::unique_ptr<StdioChannel>>::failure(
                failure("SetHandleInformation", "system_error",
                    "Unable to protect MCP parent pipe handles",
                    {{{"api", "SetHandleInformation"}, {"category", "win32"},
                        {"code", code}, {"direction", "stdout"}}}));
        }
        if (!SetHandleInformation(parent_output.value, HANDLE_FLAG_INHERIT, 0))
        {
            const auto code = GetLastError();
            return Result<std::unique_ptr<StdioChannel>>::failure(
                failure("SetHandleInformation", "system_error",
                    "Unable to protect MCP parent pipe handles",
                    {{{"api", "SetHandleInformation"}, {"category", "win32"},
                        {"code", code}, {"direction", "stdin"}}}));
        }

        try
        {
            const auto launch_command = command_line(config);
            std::vector<wchar_t> command(launch_command.begin(), launch_command.end());
            command.push_back(L'\0');

            std::wstring working_directory = config.cwd.empty() ? L"" : config.cwd.wstring();

            // Inherit the current environment, overriding only explicitly supplied
            // keys. Do not invent/expand credential references inside this library.
            std::vector<wchar_t> environment;
            if (!config.env.empty())
            {
                std::map<std::wstring, std::wstring> entries;
                auto* inherited = GetEnvironmentStringsW();
                if (!inherited) throw StructuredFailure(failure("GetEnvironmentStringsW",
                    "system_error", "Unable to read inherited process environment",
                    {{{"api", "GetEnvironmentStringsW"}, {"category", "win32"},
                        {"code", GetLastError()}}}));
                for (auto* p = inherited; *p; p += std::wcslen(p) + 1)
                {
                    std::wstring value(p);
                    const auto split = value.find(L'=', value.starts_with(L'=') ? 1 : 0);
                    if (split != std::wstring::npos)
                        entries.insert_or_assign(value.substr(0, split), value.substr(split + 1));
                }
                FreeEnvironmentStringsW(inherited);
                for (const auto& [key, value] : config.env)
                    entries.insert_or_assign(utf16(key), utf16(value));
                for (const auto& [key, value] : entries)
                {
                    if (key.empty() || key.find(L'\0') != std::wstring::npos
                        || key.find(L'=', 1) != std::wstring::npos
                        || value.find(L'\0') != std::wstring::npos)
                        throw std::runtime_error("Invalid environment entry");
                    const auto item = key + L"=" + value;
                    environment.insert(environment.end(), item.begin(), item.end());
                    environment.push_back(L'\0');
                }
                environment.push_back(L'\0');
            }

            STARTUPINFOW startup{};
            startup.cb = sizeof(startup);
            startup.dwFlags = STARTF_USESTDHANDLES;
            startup.hStdInput = child_input.value;
            startup.hStdOutput = child_output.value;
            startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
            PROCESS_INFORMATION process{};
            const auto launched = CreateProcessW(
                nullptr, command.data(), nullptr, nullptr, TRUE,
                CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                environment.empty() ? nullptr : environment.data(),
                working_directory.empty() ? nullptr : working_directory.c_str(),
                &startup, &process);
            if (!launched)
            {
                const auto code = GetLastError();
                return Result<std::unique_ptr<StdioChannel>>::failure(
                    failure("CreateProcessW", "system_error", "Unable to start MCP stdio server",
                        {{{"api", "CreateProcessW"}, {"category", "win32"},
                            {"code", code}, {"command", config.command},
                            {"cwd", config.cwd.string()}}}));
            }
            CloseHandle(process.hThread);
            channel->process_ = process.hProcess;
            channel->input_ = parent_output.value;
            channel->output_ = parent_input.value;
            parent_input.value = nullptr;
            parent_output.value = nullptr;
            return Result<std::unique_ptr<StdioChannel>>::success(std::move(channel));
        }
        catch (const StructuredFailure& ex)
        {
            return Result<std::unique_ptr<StdioChannel>>::failure(ex.error());
        }
        catch (const std::exception& ex)
        {
            return Result<std::unique_ptr<StdioChannel>>::failure(
                failure("start", "validation_error", ex.what()));
        }
#else
        int input[2] = {-1, -1};
        int output[2] = {-1, -1};
        if (pipe(input) != 0)
            return Result<std::unique_ptr<StdioChannel>>::failure(
                failure("pipe", "system_error", "Unable to create MCP input pipe",
                    {{{"errno", errno}}}));
        if (pipe(output) != 0)
        {
            const auto code = errno;
            ::close(input[0]); ::close(input[1]);
            return Result<std::unique_ptr<StdioChannel>>::failure(
                failure("pipe", "system_error", "Unable to create MCP output pipe",
                    {{{"errno", code}}}));
        }
        const auto pid = fork();
        if (pid < 0)
        {
            const auto code = errno;
            for (const auto fd : {input[0], input[1], output[0], output[1]}) ::close(fd);
            return Result<std::unique_ptr<StdioChannel>>::failure(
                failure("fork", "system_error", "Unable to spawn MCP server",
                    {{{"errno", code}}}));
        }
        if (pid == 0)
        {
            ::dup2(input[0], STDIN_FILENO);
            ::dup2(output[1], STDOUT_FILENO);
            for (const auto fd : {input[0], input[1], output[0], output[1]}) ::close(fd);
            if (!config.cwd.empty() && chdir(config.cwd.c_str()) != 0) _exit(126);
            for (const auto& [key, value] : config.env)
                if (setenv(key.c_str(), value.c_str(), 1) != 0) _exit(126);
            std::vector<char*> argv{const_cast<char*>(config.command.c_str())};
            for (const auto& arg : config.args) argv.push_back(const_cast<char*>(arg.c_str()));
            argv.push_back(nullptr);
            execvp(config.command.c_str(), argv.data());
            _exit(127);
        }
        ::close(input[0]); ::close(output[1]);
        channel->pid_ = pid;
        channel->input_ = input[1];
        channel->output_ = output[0];
        return Result<std::unique_ptr<StdioChannel>>::success(std::move(channel));
#endif
    }

    StdioChannel::~StdioChannel() { (void)stop(); }

    Result<void> StdioChannel::write_line(const std::string& line)
    {
        if (stopped_) return Result<void>::failure(
            failure("write_line", "state_error", "MCP stdio connection is closed"));
        if (line.size() > max_message_bytes || line.find('\n') != std::string::npos)
            return Result<void>::failure(
                failure("write_line", "validation_error", "Invalid MCP stdio JSON line"));
        const auto bytes = line + "\n";
        std::size_t position = 0;
        while (position < bytes.size())
        {
#ifdef _WIN32
            DWORD count = 0;
            const auto sent = WriteFile(static_cast<HANDLE>(input_),
                bytes.data() + position, static_cast<DWORD>(bytes.size() - position),
                &count, nullptr);
            if (!sent)
                return Result<void>::failure(failure("WriteFile", "system_error",
                    "Unable to write MCP stdio request",
                    {{{"api", "WriteFile"}, {"category", "win32"},
                        {"code", GetLastError()}}}));
            if (count == 0)
                return Result<void>::failure(failure("WriteFile", "transport_error",
                    "MCP stdio write completed without transferring bytes"));
#else
            // SIGPIPE is thread-masked so a dead MCP server cannot terminate Host.
            sigset_t mask{}, previous{};
            sigemptyset(&mask);
            sigaddset(&mask, SIGPIPE);
            pthread_sigmask(SIG_BLOCK, &mask, &previous);
            const auto count = ::write(input_, bytes.data() + position, bytes.size() - position);
            if (count < 0 && errno == EPIPE)
            {
                timespec no_wait{0, 0};
                sigtimedwait(&mask, nullptr, &no_wait);
            }
            const auto code = errno;
            pthread_sigmask(SIG_SETMASK, &previous, nullptr);
            if (count <= 0)
                return Result<void>::failure(failure("write", "system_error",
                    "Unable to write MCP stdio request", {{{"errno", code}}}));
#endif
            position += static_cast<std::size_t>(count);
        }
        return Result<void>::success();
    }

    Result<std::string> StdioChannel::read_line()
    {
        if (stopped_) return Result<std::string>::failure(
            failure("read_line", "state_error", "MCP stdio connection is closed"));
        const auto deadline = std::chrono::steady_clock::now()
            + std::chrono::milliseconds(timeout_ms_);
        for (;;)
        {
            if (const auto pos = buffered_.find('\n'); pos != std::string::npos)
            {
                auto line = buffered_.substr(0, pos);
                buffered_.erase(0, pos + 1);
                if (!line.empty() && line.back() == '\r') line.pop_back();
                return Result<std::string>::success(std::move(line));
            }
            if (buffered_.size() > max_message_bytes)
                return Result<std::string>::failure(
                    failure("read_line", "protocol_error", "MCP stdio message exceeds 8 MiB"));
            if (std::chrono::steady_clock::now() >= deadline)
                return Result<std::string>::failure(
                    failure("read_line", "timeout_error", "MCP stdio receive timed out"));
            std::array<char, 8192> chunk{};
#ifdef _WIN32
            DWORD available = 0;
            if (!PeekNamedPipe(static_cast<HANDLE>(output_), nullptr, 0, nullptr, &available, nullptr))
                return Result<std::string>::failure(failure("PeekNamedPipe", "system_error",
                    "MCP server stdout was closed",
                    {{{"api", "PeekNamedPipe"}, {"category", "win32"},
                        {"code", GetLastError()}}}));
            if (available == 0)
            {
                std::this_thread::sleep_for(std::chrono::milliseconds(2));
                continue;
            }
            DWORD count = 0;
            const auto got = ReadFile(static_cast<HANDLE>(output_), chunk.data(),
                static_cast<DWORD>(std::min<std::size_t>(chunk.size(), available)), &count, nullptr);
            if (!got)
                return Result<std::string>::failure(failure("ReadFile", "system_error",
                    "MCP stdout read failed",
                    {{{"api", "ReadFile"}, {"category", "win32"},
                        {"code", GetLastError()}}}));
            if (count == 0)
                return Result<std::string>::failure(failure("ReadFile", "transport_error",
                    "MCP stdio read returned no bytes"));
#else
            const auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(
                deadline - std::chrono::steady_clock::now()).count();
            pollfd descriptor{output_, POLLIN, 0};
            const auto ready = poll(&descriptor, 1, static_cast<int>(std::max<std::int64_t>(1, remaining)));
            if (ready < 0)
                return Result<std::string>::failure(failure("poll", "system_error",
                    "MCP stdout poll failed", {{{"errno", errno}}}));
            if (ready == 0) continue;
            const auto count = ::read(output_, chunk.data(), chunk.size());
            if (count <= 0)
                return Result<std::string>::failure(failure("read", "system_error",
                    "MCP server stdout was closed", {{{"errno", errno}}}));
#endif
            buffered_.append(chunk.data(), static_cast<std::size_t>(count));
        }
    }

    Result<void> StdioChannel::stop()
    {
        if (stopped_) return Result<void>::success();
        stopped_ = true;
        std::vector<Error> cleanup_errors;
#ifdef _WIN32
        auto input = static_cast<HANDLE>(input_);
        auto output = static_cast<HANDLE>(output_);
        auto process = static_cast<HANDLE>(process_);
        const auto close_checked = [&](HANDLE& handle) {
            if (handle && handle != INVALID_HANDLE_VALUE && !CloseHandle(handle))
                cleanup_errors.push_back(failure("CloseHandle", "system_error",
                    "Unable to release MCP process handle",
                    {{{"api", "CloseHandle"}, {"category", "win32"},
                        {"code", GetLastError()}}}));
            handle = nullptr;
        };
        close_checked(input); close_checked(output);
        if (process)
        {
            const auto wait = WaitForSingleObject(process, 100);
            if (wait == WAIT_FAILED)
                cleanup_errors.push_back(failure("WaitForSingleObject", "system_error",
                    "Unable to wait for MCP child",
                    {{{"api", "WaitForSingleObject"}, {"category", "win32"},
                        {"code", GetLastError()}}}));
            if (wait == WAIT_TIMEOUT && !TerminateProcess(process, 1))
                cleanup_errors.push_back(failure("TerminateProcess", "system_error",
                    "Unable to stop MCP child",
                    {{{"api", "TerminateProcess"}, {"category", "win32"},
                        {"code", GetLastError()}}}));
            close_checked(process);
        }
        input_ = nullptr; output_ = nullptr; process_ = nullptr;
#else
        if (input_ >= 0 && ::close(input_) != 0)
            cleanup_errors.push_back(failure("close", "system_error",
                "Unable to close MCP input", {{{"errno", errno}}}));
        if (output_ >= 0 && ::close(output_) != 0)
            cleanup_errors.push_back(failure("close", "system_error",
                "Unable to close MCP output", {{{"errno", errno}}}));
        if (pid_ > 0)
        {
            if (kill(pid_, SIGTERM) != 0 && errno != ESRCH)
                cleanup_errors.push_back(failure("kill", "system_error",
                    "Unable to stop MCP child", {{{"errno", errno}}}));
            // Do not block indefinitely on a misbehaving server.
            for (int i = 0; i < 20; ++i)
            {
                if (waitpid(pid_, nullptr, WNOHANG) != 0) break;
                std::this_thread::sleep_for(std::chrono::milliseconds(5));
            }
            if (waitpid(pid_, nullptr, WNOHANG) == 0)
            {
                if (kill(pid_, SIGKILL) != 0 && errno != ESRCH)
                    cleanup_errors.push_back(failure("kill", "system_error",
                        "Unable to terminate MCP child", {{{"errno", errno}}}));
                if (waitpid(pid_, nullptr, 0) < 0 && errno != ECHILD)
                    cleanup_errors.push_back(failure("waitpid", "system_error",
                        "Unable to reap MCP child", {{{"errno", errno}}}));
            }
        }
        input_ = -1; output_ = -1; pid_ = -1;
#endif
        if (!cleanup_errors.empty())
            return Result<void>::failure({"mcp_client.stdio", "stop",
                "cleanup_error", "Unable to completely release MCP child resources",
                {}, std::move(cleanup_errors)});
        return Result<void>::success();
    }
}
