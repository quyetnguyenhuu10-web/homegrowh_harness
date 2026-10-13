#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include "../terminal_pty.h"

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
    }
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
            if (stop_pipe[1] >= 0) (void)::write(stop_pipe[1], "!", 1);
            if (reader.joinable()) reader.join();
            if (stop_pipe[0] >= 0) ::close(stop_pipe[0]);
            if (stop_pipe[1] >= 0) ::close(stop_pipe[1]);
            if (master >= 0) ::close(master); // PTY hangup on explicit close
        }
    };
    pty::pty(std::unique_ptr<impl> owner) : impl_(std::move(owner)) {}
    pty::~pty() = default;
    std::unique_ptr<pty> pty::open(const launch& config)
    {
        if (config.columns < 1 || config.columns > 32767 || config.rows < 1 || config.rows > 32767)
            throw std::invalid_argument("terminal dimensions must be between 1 and 32767");
        auto owner = std::make_unique<impl>();
        if (::pipe2(owner->stop_pipe, O_CLOEXEC) != 0) unixerror("pipe2(terminal reader stop)");
        winsize size{static_cast<unsigned short>(config.rows),
            static_cast<unsigned short>(config.columns), 0, 0};
        const pid_t pid = ::forkpty(&owner->master, nullptr, nullptr, &size);
        if (pid < 0) unixerror("forkpty");
        if (pid == 0)
        {
            // Child owns the pseudoterminal as its controlling terminal.
            if (::chdir(config.workdir.c_str()) != 0) _exit(126);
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
        instance->impl_->reader = std::jthread([instance]
        {
            std::array<char, 16384> buffer{};
            for (;;)
            {
                pollfd descriptors[2]{{instance->impl_->master, POLLIN, 0},
                    {instance->impl_->stop_pipe[0], POLLIN, 0}};
                const int count = ::poll(descriptors, 2, -1); // no independent timeout
                if (count < 0 && errno == EINTR) continue;
                if (count <= 0 || (descriptors[1].revents & POLLIN)) break;
                if (!(descriptors[0].revents & (POLLIN | POLLHUP))) break;
                const auto bytes = ::read(instance->impl_->master, buffer.data(), buffer.size());
                if (bytes <= 0) break;
                instance->output_.append(std::string_view(buffer.data(), static_cast<std::size_t>(bytes)));
            }
        });
        return terminal;
    }
    void pty::write(std::string_view bytes)
    {
        if (impl_->closed) throw std::runtime_error("terminal is closed");
        while (!bytes.empty())
        {
            const ssize_t count = ::write(impl_->master, bytes.data(), bytes.size());
            if (count < 0 && errno == EINTR) continue;
            if (count < 0) unixerror("write(PTY)");
            if (!count) throw std::runtime_error("PTY write returned zero bytes");
            bytes.remove_prefix(static_cast<std::size_t>(count));
        }
    }
    void pty::resize(int columns, int rows)
    {
        if (columns < 1 || columns > 32767 || rows < 1 || rows > 32767)
            throw std::invalid_argument("terminal dimensions must be between 1 and 32767");
        winsize size{static_cast<unsigned short>(rows), static_cast<unsigned short>(columns), 0, 0};
        if (::ioctl(impl_->master, TIOCSWINSZ, &size) < 0) unixerror("ioctl(TIOCSWINSZ)");
    }
    void pty::send_ctrl_c()
    {
        // Ctrl+C is terminal input. Its effect is not observed or awaited.
        write("\x03");
    }
    void pty::kill()
    {
        if (impl_->closed) throw std::runtime_error("terminal is closed");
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
            do { checked = ::waitpid(impl_->pid, &code, WNOHANG); }
            while (checked < 0 && errno == EINTR);
            if (checked < 0) unixerror("waitpid(PTY child)");
            if (checked == impl_->pid)
            {
                impl_->reaped = true;
                impl_->cached_exit_code = WIFEXITED(code) ? WEXITSTATUS(code)
                    : WIFSIGNALED(code) ? 128 + WTERMSIG(code) : 1;
            }
        }
        return {{"running", !impl_->reaped && !impl_->closed}, {"pid", impl_->pid},
            {"exitCode", impl_->reaped ? nlohmann::json(impl_->cached_exit_code) : nlohmann::json(nullptr)}};
    }
    nlohmann::json pty::read(std::uint64_t cursor, std::size_t limit) const { return output_.read(cursor, limit); }
    void pty::close()
    {
        if (impl_->closed.exchange(true)) return;
        if (impl_->master >= 0) { ::close(impl_->master); impl_->master = -1; }
    }
}
