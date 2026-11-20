// One native process operation and declaration pair; OS behavior stays in its original branch.
#if defined(_WIN32)

#include "run_native_process.h"

#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <Windows.h>

#include <array>
#include <memory>
#include <string_view>
#include <system_error>
#include <thread>

namespace shell::detail
{
namespace
{
struct handle_guard
{
    HANDLE value = nullptr;
    ~handle_guard()
    {
        if (value && value != INVALID_HANDLE_VALUE)
            CloseHandle(value);
    }
    handle_guard() = default;
    handle_guard(const handle_guard&) = delete;
    handle_guard& operator=(const handle_guard&) = delete;
    void reset(HANDLE next = nullptr)
    {
        if (value && value != INVALID_HANDLE_VALUE)
            CloseHandle(value);
        value = next;
    }
};

nlohmann::json system_error(std::string_view operation, DWORD code)
{
    return {{"source", "Shell"},
            {"operation", operation},
            {"type", "system_error"},
            {"message", std::error_code(static_cast<int>(code), std::system_category()).message()},
            {"data", nlohmann::json::array(
                         {{{"api_code", code}, {"code", code}, {"category", "win32"}, {"api", operation}}})},
            {"causes", nlohmann::json::array()}};
}

std::wstring from_utf8(const std::string& source)
{
    if (source.empty())
        return {};
    const int needed = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, source.data(),
                                           static_cast<int>(source.size()), nullptr, 0);
    if (!needed)
        throw std::system_error(static_cast<int>(GetLastError()), std::system_category(),
                                "MultiByteToWideChar");
    std::wstring value(static_cast<std::size_t>(needed), L'\0');
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, source.data(), static_cast<int>(source.size()),
                            value.data(), needed) != needed)
        throw std::system_error(static_cast<int>(GetLastError()), std::system_category(),
                                "MultiByteToWideChar");
    return value;
}

std::wstring quote_command_argument(std::wstring_view value)
{
    if (!value.empty() && value.find_first_of(L" \t\n\v\"") == std::wstring_view::npos)
        return std::wstring(value);
    std::wstring result(1, L'\"');
    std::size_t slashes = 0;
    for (wchar_t ch : value)
    {
        if (ch == L'\\')
        {
            ++slashes;
            continue;
        }
        if (ch == L'\"')
        {
            result.append(slashes * 2 + 1, L'\\');
            result.push_back(L'\"');
            slashes = 0;
            continue;
        }
        result.append(slashes, L'\\');
        slashes = 0;
        result.push_back(ch);
    }
    result.append(slashes * 2, L'\\');
    result.push_back(L'\"');
    return result;
}

void drain(HANDLE pipe, std::string& text, bool& truncated, std::optional<nlohmann::json>& failure,
           std::size_t limit)
{
    std::array<char, 8192> bytes{};
    DWORD received = 0;
    while (ReadFile(pipe, bytes.data(), static_cast<DWORD>(bytes.size()), &received, nullptr))
    {
        if (received == 0)
            break;
        text.append(bytes.data(), received);
        if (limit && text.size() > limit)
        {
            text.erase(0, text.size() - limit);
            truncated = true;
        }
    }
    const DWORD error = GetLastError();
    if (error != ERROR_BROKEN_PIPE && error != ERROR_HANDLE_EOF)
        failure = system_error("ReadFile", error);
}
} // namespace

ProcessOutcome run_native_process(const std::filesystem::path& executable,
                                  const std::vector<std::string>& arguments,
                                  const std::filesystem::path& working_directory,
                                  std::size_t max_output_bytes, command_line_mode mode)
{
    ProcessOutcome result;
    try
    {
        SECURITY_ATTRIBUTES attributes{};
        attributes.nLength = sizeof(attributes);
        attributes.bInheritHandle = TRUE;
        handle_guard stdin_read, stdin_write, stdout_read, stdout_write, stderr_read, stderr_write;
        if (!CreatePipe(&stdin_read.value, &stdin_write.value, &attributes, 0) ||
            !CreatePipe(&stdout_read.value, &stdout_write.value, &attributes, 0) ||
            !CreatePipe(&stderr_read.value, &stderr_write.value, &attributes, 0))
        {
            result.error = system_error("CreatePipe", GetLastError());
            return result;
        }
        if (!SetHandleInformation(stdout_read.value, HANDLE_FLAG_INHERIT, 0) ||
            !SetHandleInformation(stderr_read.value, HANDLE_FLAG_INHERIT, 0) ||
            !SetHandleInformation(stdin_write.value, HANDLE_FLAG_INHERIT, 0))
        {
            result.error = system_error("SetHandleInformation", GetLastError());
            return result;
        }
        std::wstring command = quote_command_argument(executable.wstring());
        for (std::size_t i = 0; i < arguments.size(); ++i)
        {
            command.push_back(L' ');
            // cmd /S /C consumes shell syntax, not a CRT argv element.
            if (mode == command_line_mode::cmd_command && i + 1 == arguments.size())
                command += L"\"" + from_utf8(arguments[i]) + L"\"";
            else
                command += quote_command_argument(from_utf8(arguments[i]));
        }
        STARTUPINFOW startup{};
        startup.cb = sizeof(startup);
        startup.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
        startup.wShowWindow = SW_HIDE;
        startup.hStdInput = stdin_read.value;
        startup.hStdOutput = stdout_write.value;
        startup.hStdError = stderr_write.value;
        PROCESS_INFORMATION info{};
        const auto directory = working_directory.wstring();
        if (!CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW,
                            nullptr, directory.empty() ? nullptr : directory.c_str(), &startup, &info))
        {
            result.error = system_error("CreateProcessW", GetLastError());
            return result;
        }
        handle_guard process, thread;
        process.value = info.hProcess;
        thread.value = info.hThread;
        stdin_read.reset();
        stdin_write.reset();
        stdout_write.reset();
        stderr_write.reset();

        std::optional<nlohmann::json> stdout_error, stderr_error;
        std::jthread out(
            [&]
            {
                drain(stdout_read.value, result.stdout_text, result.stdout_truncated, stdout_error,
                      max_output_bytes);
            });
        std::jthread err(
            [&]
            {
                drain(stderr_read.value, result.stderr_text, result.stderr_truncated, stderr_error,
                      max_output_bytes);
            });
        const DWORD waited = WaitForSingleObject(process.value, INFINITE);
        if (waited != WAIT_OBJECT_0)
            result.error = system_error("WaitForSingleObject",
                                        waited == WAIT_FAILED ? GetLastError() : ERROR_INVALID_DATA);
        else
        {
            DWORD code = 0;
            if (!GetExitCodeProcess(process.value, &code))
                result.error = system_error("GetExitCodeProcess", GetLastError());
            else
                result.exit_code = code;
        }
        out.join();
        err.join();
        // Distinct pipe failures are retained even if process wait failed.
        if (stdout_error)
        {
            if (result.error)
                (*result.error)["causes"].push_back(std::move(*stdout_error));
            else
                result.error = std::move(stdout_error);
        }
        if (stderr_error)
        {
            if (result.error)
                (*result.error)["causes"].push_back(std::move(*stderr_error));
            else
                result.error = std::move(stderr_error);
        }
    }
    catch (const std::system_error& error)
    {
        // The UTF-8 conversion can throw with GetLastError; keep its code
        // rather than downgrading it to an unstructured exception message.
        result.error = system_error("MultiByteToWideChar", static_cast<DWORD>(error.code().value()));
        (*result.error)["message"] = error.what();
    }
    catch (const std::exception& error)
    {
        result.error = {{"source", "Shell"},
                        {"operation", "run_native_process"},
                        {"type", "exception"},
                        {"message", error.what()},
                        {"data", nlohmann::json::array()},
                        {"causes", nlohmann::json::array()}};
    }
    return result;
}
} // namespace shell::detail

#elif defined(__linux__)

#include "run_native_process.h"

#include <array>
#include <cerrno>
#include <cstring>
#include <fcntl.h>
#include <system_error>
#include <thread>
#include <unistd.h>
#include <sys/wait.h>

namespace shell::detail
{
namespace
{
struct fd_guard
{
    int fd = -1;
    ~fd_guard()
    {
        if (fd >= 0)
            ::close(fd);
    }
    fd_guard() = default;
    fd_guard(const fd_guard&) = delete;
    fd_guard& operator=(const fd_guard&) = delete;
    void reset(int next = -1)
    {
        if (fd >= 0)
            ::close(fd);
        fd = next;
    }
};

nlohmann::json system_error(std::string_view operation, int code)
{
    return {{"source", "Shell"},
            {"operation", operation},
            {"type", "system_error"},
            {"message", std::error_code(code, std::generic_category()).message()},
            {"data", nlohmann::json::array({{{"errno", code}, {"api", operation}}})},
            {"causes", nlohmann::json::array()}};
}

bool make_pipe(fd_guard& read, fd_guard& write)
{
    int pair[2]{};
    if (::pipe2(pair, O_CLOEXEC) != 0)
        return false;
    read.fd = pair[0];
    write.fd = pair[1];
    return true;
}

void drain(int fd, std::string& text, bool& truncated, std::optional<nlohmann::json>& failure,
           std::size_t limit)
{
    std::array<char, 8192> buffer{};
    for (;;)
    {
        const ssize_t size = ::read(fd, buffer.data(), buffer.size());
        if (size == 0)
            return;
        if (size < 0)
        {
            if (errno == EINTR)
                continue;
            failure = system_error("read", errno);
            return;
        }
        text.append(buffer.data(), static_cast<std::size_t>(size));
        if (limit && text.size() > limit)
        {
            text.erase(0, text.size() - limit);
            truncated = true;
        }
    }
}
} // namespace

ProcessOutcome run_native_process(const std::filesystem::path& executable,
                                  const std::vector<std::string>& arguments,
                                  const std::filesystem::path& working_directory,
                                  std::size_t max_output_bytes, command_line_mode)
{
    ProcessOutcome result;
    try
    {
        fd_guard stdout_read, stdout_write, stderr_read, stderr_write;
        fd_guard status_read, status_write;
        if (!make_pipe(stdout_read, stdout_write) || !make_pipe(stderr_read, stderr_write) ||
            !make_pipe(status_read, status_write))
        {
            result.error = system_error("pipe2", errno);
            return result;
        }
        std::vector<std::string> owned_args;
        owned_args.reserve(arguments.size() + 1);
        owned_args.push_back(executable.string());
        owned_args.insert(owned_args.end(), arguments.begin(), arguments.end());
        std::vector<char*> argv;
        argv.reserve(owned_args.size() + 1);
        for (auto& arg : owned_args)
            argv.push_back(arg.data());
        argv.push_back(nullptr);

        const pid_t pid = ::fork();
        if (pid < 0)
        {
            result.error = system_error("fork", errno);
            return result;
        }
        if (pid == 0)
        {
            stdout_read.reset();
            stderr_read.reset();
            status_read.reset();
            const int null_fd = ::open("/dev/null", O_RDONLY);
            int failure = 0;
            if (null_fd < 0 || ::dup2(null_fd, STDIN_FILENO) < 0 ||
                ::dup2(stdout_write.fd, STDOUT_FILENO) < 0 || ::dup2(stderr_write.fd, STDERR_FILENO) < 0 ||
                ::chdir(working_directory.c_str()) < 0)
                failure = errno;
            if (null_fd >= 0)
                ::close(null_fd);
            stdout_write.reset();
            stderr_write.reset();
            if (!failure)
            {
                ::execv(owned_args.front().c_str(), argv.data());
                failure = errno;
            }
            static_cast<void>(::write(status_write.fd, &failure, sizeof(failure)));
            ::_exit(127);
        }
        stdout_write.reset();
        stderr_write.reset();
        status_write.reset();
        std::optional<nlohmann::json> stdout_error, stderr_error;
        std::jthread out(
            [&]
            {
                drain(stdout_read.fd, result.stdout_text, result.stdout_truncated, stdout_error,
                      max_output_bytes);
            });
        std::jthread err(
            [&]
            {
                drain(stderr_read.fd, result.stderr_text, result.stderr_truncated, stderr_error,
                      max_output_bytes);
            });

        int startup_errno = 0;
        ssize_t received;
        do
        {
            received = ::read(status_read.fd, &startup_errno, sizeof(startup_errno));
        } while (received < 0 && errno == EINTR);
        if (received > 0)
            result.error = system_error("execv", startup_errno);
        else if (received < 0)
            result.error = system_error("read_startup", errno);
        int status = 0;
        pid_t waited;
        do
        {
            waited = ::waitpid(pid, &status, 0);
        } while (waited < 0 && errno == EINTR);
        if (waited < 0 && !result.error)
            result.error = system_error("waitpid", errno);
        if (waited == pid)
            result.exit_code = WIFEXITED(status)     ? WEXITSTATUS(status)
                               : WIFSIGNALED(status) ? 128 + WTERMSIG(status)
                                                     : -1;
        out.join();
        err.join();
        if (stdout_error)
        {
            if (result.error)
                (*result.error)["causes"].push_back(std::move(*stdout_error));
            else
                result.error = std::move(stdout_error);
        }
        if (stderr_error)
        {
            if (result.error)
                (*result.error)["causes"].push_back(std::move(*stderr_error));
            else
                result.error = std::move(stderr_error);
        }
    }
    catch (const std::system_error& error)
    {
        result.error = system_error("run_native_process", error.code().value());
        (*result.error)["data"].push_back({{"category", error.code().category().name()}});
        (*result.error)["message"] = error.what();
    }
    catch (const std::exception& error)
    {
        result.error = {{"source", "Shell"},
                        {"operation", "run_native_process"},
                        {"type", "exception"},
                        {"message", error.what()},
                        {"data", nlohmann::json::array()},
                        {"causes", nlohmann::json::array()}};
    }
    return result;
}
} // namespace shell::detail

#else
#error "Shell supports Windows and Linux only"
#endif
