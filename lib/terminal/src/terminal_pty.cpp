// One native PTY leaf for both supported platforms.
// OS branches retain their native resource and error semantics; no forwarding layer.
#if defined(_WIN32)

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include "terminal_pty.h"

#include <Windows.h>

#include <array>
#include <algorithm>
#include <atomic>
#include <climits>
#include <limits>
#include <utility>
#include <stdexcept>
#include <string>
#include <system_error>
#include <thread>

namespace terminal
{
namespace
{
[[noreturn]] void winerror(const char* operation)
{
    throw std::system_error(static_cast<int>(GetLastError()), std::system_category(), operation);
}
void checked(HRESULT result, const char* operation)
{
    if (FAILED(result))
        throw std::system_error(static_cast<int>(result), std::system_category(), operation);
}
class handle final
{
  public:
    HANDLE value = nullptr;
    handle() = default;
    explicit handle(HANDLE raw) : value(raw) {}
    ~handle() { reset(); }
    handle(const handle&) = delete;
    handle& operator=(const handle&) = delete;
    handle(handle&& source) noexcept : value(std::exchange(source.value, nullptr)) {}
    handle& operator=(handle&& source) noexcept
    {
        if (this != &source)
        {
            reset();
            value = std::exchange(source.value, nullptr);
        }
        return *this;
    }
    void reset()
    {
        if (value && value != INVALID_HANDLE_VALUE)
            CloseHandle(value);
        value = nullptr;
    }
};
std::wstring wide(std::string_view input)
{
    if (input.empty())
        return {};
    if (input.size() > INT_MAX)
        throw std::invalid_argument("terminal argument exceeds UTF8 limits");
    const int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, input.data(),
                                         static_cast<int>(input.size()), nullptr, 0);
    if (size <= 0)
        winerror("MultiByteToWideChar(terminal)");
    std::wstring result(size, L'\0');
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, input.data(), static_cast<int>(input.size()),
                             result.data(), size))
        winerror("MultiByteToWideChar(terminal)");
    return result;
}
std::wstring quote(std::wstring_view input)
{
    if (!input.empty() && input.find_first_of(L" \t\n\v\"") == std::wstring_view::npos)
        return std::wstring(input);
    std::wstring result = L"\"";
    std::size_t slash = 0;
    for (wchar_t c : input)
    {
        if (c == L'\\')
        {
            ++slash;
            continue;
        }
        result.append(slash * (c == L'"' ? 2 : 1), L'\\');
        slash = 0;
        if (c == L'"')
            result += L"\\\"";
        else
            result.push_back(c);
    }
    result.append(slash * 2, L'\\');
    return result + L'"';
}
std::wstring command_line(const launch& config)
{
    std::wstring result = quote(config.executable.wstring());
    for (const auto& argument : config.arguments)
        result += L" " + quote(wide(argument));
    return result;
}
class attribute_list final
{
  public:
    explicit attribute_list(HPCON console)
    {
        SIZE_T size = 0;
        InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
        storage_.resize(size);
        list_ = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage_.data());
        if (!InitializeProcThreadAttributeList(list_, 1, 0, &size))
            winerror("InitializeProcThreadAttributeList(ConPTY)");
        initialized_ = true;
        if (!UpdateProcThreadAttribute(list_, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, console,
                                       sizeof(console), nullptr, nullptr))
            winerror("UpdateProcThreadAttribute(ConPTY)");
    }
    ~attribute_list()
    {
        if (initialized_)
            DeleteProcThreadAttributeList(list_);
    }
    LPPROC_THREAD_ATTRIBUTE_LIST get() const noexcept { return list_; }

  private:
    std::vector<unsigned char> storage_;
    LPPROC_THREAD_ATTRIBUTE_LIST list_ = nullptr;
    bool initialized_ = false;
};
} // namespace

struct pty::impl
{
    handle input;
    handle output;
    handle process;
    HPCON console = nullptr;
    std::thread reader;
    std::atomic<bool> closed = false;

    ~impl()
    {
        // No forced process termination. Closing the pseudoconsole is
        // equivalent to disconnecting the terminal, only on explicit close.
        input.reset();
        if (console)
        {
            ClosePseudoConsole(console);
            console = nullptr;
        }
        if (reader.joinable())
        {
            CancelSynchronousIo(reader.native_handle());
            reader.join();
        }
        output.reset();
    }
};

pty::pty(std::unique_ptr<impl> owner) : impl_(std::move(owner)) {}
pty::~pty() = default;

std::unique_ptr<pty> pty::open(const launch& config)
{
    if (config.columns < 1 || config.columns > 32767 || config.rows < 1 || config.rows > 32767)
        throw std::invalid_argument("terminal dimensions must be between 1 and 32767");
    auto state = std::make_unique<impl>();
    HANDLE input_read = nullptr, input_write = nullptr;
    if (!CreatePipe(&input_read, &input_write, nullptr, 0))
        winerror("CreatePipe(ConPTY stdin)");
    handle pc_input(input_read);
    state->input = handle(input_write);

    HANDLE output_read = nullptr, output_write = nullptr;
    if (!CreatePipe(&output_read, &output_write, nullptr, 0))
        winerror("CreatePipe(ConPTY stdout)");
    state->output = handle(output_read);
    handle pc_output(output_write);
    checked(CreatePseudoConsole({static_cast<SHORT>(config.columns), static_cast<SHORT>(config.rows)},
                                pc_input.value, pc_output.value, 0, &state->console),
            "CreatePseudoConsole");

    // ConPTY can emit output while CreateProcessW is attaching its client.
    // Drain concurrently before launching: a full synchronous stdout pipe
    // would otherwise block console initialization itself.
    auto terminal = std::make_unique<pty>(std::move(state));
    auto* instance = terminal.get();
    instance->impl_->reader = std::thread(
        [instance]
        {
            std::array<char, 16384> buffer{};
            while (true)
            {
                DWORD received = 0;
                if (!ReadFile(instance->impl_->output.value, buffer.data(), static_cast<DWORD>(buffer.size()),
                              &received, nullptr) ||
                    received == 0)
                    break;
                instance->output_.append(std::string_view(buffer.data(), received));
            }
        });

    attribute_list attributes(instance->impl_->console);
    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof(startup);
    // The detached worker itself has stdin/stdout/stderr attached to NUL.
    // Explicit NULL startup handles prevent a ConPTY client inheriting
    // those OS-level NUL streams and immediately observing stdin EOF.
    // This matches the documented node-pty ConPTY process bootstrap.
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = nullptr;
    startup.StartupInfo.hStdOutput = nullptr;
    startup.StartupInfo.hStdError = nullptr;
    startup.lpAttributeList = attributes.get();
    PROCESS_INFORMATION process{};
    std::wstring command = command_line(config);
    std::vector<wchar_t> command_buffer(command.begin(), command.end());
    command_buffer.push_back(L'\0');
    const std::wstring executable = config.executable.wstring();
    const std::wstring workdir = config.workdir.wstring();
    if (!CreateProcessW(executable.c_str(), command_buffer.data(), nullptr, nullptr, FALSE,
                        EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT, nullptr, workdir.c_str(),
                        &startup.StartupInfo, &process))
        winerror("CreateProcessW(ConPTY child)");
    instance->impl_->process = handle(process.hProcess);
    handle thread(process.hThread);
    // Keep the pseudoconsole endpoints alive through CreateProcessW.
    // Microsoft documents closing them *after* the client is created;
    // doing it before launch causes an immediate EOF for console clients.
    pc_input.reset();
    pc_output.reset();

    return terminal;
}

void pty::write(std::string_view bytes)
{
    if (impl_->closed)
        throw std::runtime_error("terminal is closed");
    while (!bytes.empty())
    {
        DWORD written = 0;
        if (!WriteFile(impl_->input.value, bytes.data(),
                       static_cast<DWORD>((std::min)(bytes.size(), std::size_t(65536))), &written, nullptr))
            winerror("WriteFile(ConPTY input)");
        if (!written)
            throw std::runtime_error("ConPTY input write returned zero bytes");
        bytes.remove_prefix(written);
    }
}
void pty::resize(int columns, int rows)
{
    if (impl_->closed)
        throw std::runtime_error("terminal is closed");
    if (columns < 1 || columns > 32767 || rows < 1 || rows > 32767)
        throw std::invalid_argument("terminal dimensions must be between 1 and 32767");
    checked(ResizePseudoConsole(impl_->console, {static_cast<SHORT>(columns), static_cast<SHORT>(rows)}),
            "ResizePseudoConsole");
}
void pty::send_ctrl_c()
{
    // Ctrl+C is terminal input, not a process-management operation.
    // Never inspect PIDs, terminate descendants or wait for an outcome.
    write("\x03");
}
void pty::kill()
{
    if (impl_->closed)
        throw std::runtime_error("terminal is closed");
    if (!TerminateProcess(impl_->process.value, 1))
    {
        const DWORD code = GetLastError();
        DWORD exit_code = STILL_ACTIVE;
        if (code != ERROR_ACCESS_DENIED || !GetExitCodeProcess(impl_->process.value, &exit_code) ||
            exit_code == STILL_ACTIVE)
        {
            SetLastError(code);
            winerror("TerminateProcess(ConPTY child)");
        }
    }
    // The worker sends the tool result before exiting and releasing its
    // PTY; ClosePseudoConsole and reader thread join must not delay it.
}
nlohmann::json pty::status() const
{
    DWORD code = STILL_ACTIVE;
    if (!GetExitCodeProcess(impl_->process.value, &code))
        winerror("GetExitCodeProcess(ConPTY child)");
    return {{"running", !impl_->closed && code == STILL_ACTIVE},
            {"pid", GetProcessId(impl_->process.value)},
            {"exitCode", code == STILL_ACTIVE ? nlohmann::json(nullptr) : nlohmann::json(code)}};
}
nlohmann::json pty::read(std::uint64_t cursor, std::size_t limit) const
{
    return output_.read(cursor, limit);
}
void pty::close()
{
    if (impl_->closed.exchange(true))
        return;
    impl_->input.reset();
    if (impl_->console)
    {
        ClosePseudoConsole(impl_->console);
        impl_->console = nullptr;
    }
}
} // namespace terminal

#elif defined(__linux__)

#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include "terminal_pty.h"

#include <array>
#include <atomic>
#include <cerrno>
#include <csignal>
#include <cstring>
#include <fcntl.h>
#include <poll.h>
#include <pty.h>
#include <stdexcept>
#include <string>
#include <system_error>
#include <thread>
#include <unistd.h>
#include <sys/ioctl.h>
#include <sys/wait.h>

namespace terminal
{
namespace
{
[[noreturn]] void unixerror(const char* operation)
{
    throw std::system_error(errno, std::generic_category(), operation);
}
} // namespace
struct pty::impl
{
    int master = -1;
    int stop_pipe[2]{-1, -1};
    pid_t pid = -1;
    std::jthread reader;
    std::atomic<bool> closed = false;
    bool reaped = false;
    int cached_exit_code = 0;
    ~impl()
    {
        if (stop_pipe[1] >= 0)
            (void)::write(stop_pipe[1], "!", 1);
        if (reader.joinable())
            reader.join();
        if (stop_pipe[0] >= 0)
            ::close(stop_pipe[0]);
        if (stop_pipe[1] >= 0)
            ::close(stop_pipe[1]);
        if (master >= 0)
            ::close(master); // PTY hangup on explicit close
    }
};
pty::pty(std::unique_ptr<impl> owner) : impl_(std::move(owner)) {}
pty::~pty() = default;
std::unique_ptr<pty> pty::open(const launch& config)
{
    if (config.columns < 1 || config.columns > 32767 || config.rows < 1 || config.rows > 32767)
        throw std::invalid_argument("terminal dimensions must be between 1 and 32767");
    auto owner = std::make_unique<impl>();
    if (::pipe2(owner->stop_pipe, O_CLOEXEC) != 0)
        unixerror("pipe2(terminal reader stop)");
    winsize size{static_cast<unsigned short>(config.rows), static_cast<unsigned short>(config.columns), 0, 0};
    const pid_t pid = ::forkpty(&owner->master, nullptr, nullptr, &size);
    if (pid < 0)
        unixerror("forkpty");
    if (pid == 0)
    {
        // Child owns the pseudoterminal as its controlling terminal.
        if (::chdir(config.workdir.c_str()) != 0)
            _exit(126);
        const std::string binary = config.executable.string();
        std::vector<char*> args{const_cast<char*>(binary.c_str())};
        for (const auto& value : config.arguments)
            args.push_back(const_cast<char*>(value.c_str()));
        args.push_back(nullptr);
        ::execv(binary.c_str(), args.data());
        _exit(127);
    }
    owner->pid = pid;
    auto terminal = std::make_unique<pty>(std::move(owner));
    auto* instance = terminal.get();
    instance->impl_->reader = std::jthread(
        [instance]
        {
            std::array<char, 16384> buffer{};
            for (;;)
            {
                pollfd descriptors[2]{{instance->impl_->master, POLLIN, 0},
                                      {instance->impl_->stop_pipe[0], POLLIN, 0}};
                const int count = ::poll(descriptors, 2, -1); // no independent timeout
                if (count < 0 && errno == EINTR)
                    continue;
                if (count <= 0 || (descriptors[1].revents & POLLIN))
                    break;
                if (!(descriptors[0].revents & (POLLIN | POLLHUP)))
                    break;
                const auto bytes = ::read(instance->impl_->master, buffer.data(), buffer.size());
                if (bytes <= 0)
                    break;
                instance->output_.append(std::string_view(buffer.data(), static_cast<std::size_t>(bytes)));
            }
        });
    return terminal;
}
void pty::write(std::string_view bytes)
{
    if (impl_->closed)
        throw std::runtime_error("terminal is closed");
    while (!bytes.empty())
    {
        const ssize_t count = ::write(impl_->master, bytes.data(), bytes.size());
        if (count < 0 && errno == EINTR)
            continue;
        if (count < 0)
            unixerror("write(PTY)");
        if (!count)
            throw std::runtime_error("PTY write returned zero bytes");
        bytes.remove_prefix(static_cast<std::size_t>(count));
    }
}
void pty::resize(int columns, int rows)
{
    if (columns < 1 || columns > 32767 || rows < 1 || rows > 32767)
        throw std::invalid_argument("terminal dimensions must be between 1 and 32767");
    winsize size{static_cast<unsigned short>(rows), static_cast<unsigned short>(columns), 0, 0};
    if (::ioctl(impl_->master, TIOCSWINSZ, &size) < 0)
        unixerror("ioctl(TIOCSWINSZ)");
}
void pty::send_ctrl_c()
{
    // Ctrl+C is terminal input. Its effect is not observed or awaited.
    write("\x03");
}
void pty::kill()
{
    if (impl_->closed)
        throw std::runtime_error("terminal is closed");
    // forkpty creates a new session with the shell as its process-group leader.
    // Signal the whole PTY process group rather than just its leader.
    if (::kill(-impl_->pid, SIGKILL) < 0 && errno != ESRCH)
        unixerror("kill(PTY process group)");
    // PTY teardown happens after the worker replies and exits, not while
    // the client is waiting for the kill acknowledgement.
}
nlohmann::json pty::status() const
{
    if (!impl_->reaped)
    {
        int code = 0;
        pid_t checked;
        do
        {
            checked = ::waitpid(impl_->pid, &code, WNOHANG);
        } while (checked < 0 && errno == EINTR);
        if (checked < 0)
            unixerror("waitpid(PTY child)");
        if (checked == impl_->pid)
        {
            impl_->reaped = true;
            impl_->cached_exit_code = WIFEXITED(code)     ? WEXITSTATUS(code)
                                      : WIFSIGNALED(code) ? 128 + WTERMSIG(code)
                                                          : 1;
        }
    }
    return {{"running", !impl_->reaped && !impl_->closed},
            {"pid", impl_->pid},
            {"exitCode", impl_->reaped ? nlohmann::json(impl_->cached_exit_code) : nlohmann::json(nullptr)}};
}
nlohmann::json pty::read(std::uint64_t cursor, std::size_t limit) const
{
    return output_.read(cursor, limit);
}
void pty::close()
{
    if (impl_->closed.exchange(true))
        return;
    if (impl_->master >= 0)
    {
        ::close(impl_->master);
        impl_->master = -1;
    }
}
} // namespace terminal

#else
#error "Terminal supports Windows and Linux only"
#endif
