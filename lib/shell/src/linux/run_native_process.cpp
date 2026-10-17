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
            ~fd_guard() { if (fd >= 0) ::close(fd); }
            fd_guard() = default;
            fd_guard(const fd_guard&) = delete;
            fd_guard& operator=(const fd_guard&) = delete;
            void reset(int next = -1)
            {
                if (fd >= 0) ::close(fd);
                fd = next;
            }
        };

        nlohmann::json system_error(std::string_view operation, int code)
        {
            return {{"source", "Shell"}, {"operation", operation}, {"type", "system_error"},
                {"message", std::error_code(code, std::generic_category()).message()},
                {"data", nlohmann::json::array({{{"errno", code}, {"api", operation}}})},
                {"causes", nlohmann::json::array()}};
        }

        bool make_pipe(fd_guard& read, fd_guard& write)
        {
            int pair[2]{};
            if (::pipe2(pair, O_CLOEXEC) != 0) return false;
            read.fd = pair[0];
            write.fd = pair[1];
            return true;
        }

        void drain(int fd, std::string& text, bool& truncated,
            std::optional<nlohmann::json>& failure, std::size_t limit)
        {
            std::array<char, 8192> buffer{};
            for (;;)
            {
                const ssize_t size = ::read(fd, buffer.data(), buffer.size());
                if (size == 0) return;
                if (size < 0)
                {
                    if (errno == EINTR) continue;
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
    }

    ProcessOutcome run_native_process(const std::filesystem::path& executable,
        const std::vector<std::string>& arguments,
        const std::filesystem::path& working_directory, std::size_t max_output_bytes, command_line_mode)
    {
        ProcessOutcome result;
        try
        {
            fd_guard stdout_read, stdout_write, stderr_read, stderr_write;
            fd_guard status_read, status_write;
            if (!make_pipe(stdout_read, stdout_write) || !make_pipe(stderr_read, stderr_write)
                || !make_pipe(status_read, status_write))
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
            for (auto& arg : owned_args) argv.push_back(arg.data());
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
                if (null_fd < 0 || ::dup2(null_fd, STDIN_FILENO) < 0
                    || ::dup2(stdout_write.fd, STDOUT_FILENO) < 0
                    || ::dup2(stderr_write.fd, STDERR_FILENO) < 0
                    || ::chdir(working_directory.c_str()) < 0)
                    failure = errno;
                if (null_fd >= 0) ::close(null_fd);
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
            std::jthread out([&] { drain(stdout_read.fd, result.stdout_text,
                result.stdout_truncated, stdout_error, max_output_bytes); });
            std::jthread err([&] { drain(stderr_read.fd, result.stderr_text,
                result.stderr_truncated, stderr_error, max_output_bytes); });

            int startup_errno = 0;
            ssize_t received;
            do { received = ::read(status_read.fd, &startup_errno, sizeof(startup_errno)); }
            while (received < 0 && errno == EINTR);
            if (received > 0)
                result.error = system_error("execv", startup_errno);
            else if (received < 0)
                result.error = system_error("read_startup", errno);
            int status = 0;
            pid_t waited;
            do { waited = ::waitpid(pid, &status, 0); }
            while (waited < 0 && errno == EINTR);
            if (waited < 0 && !result.error)
                result.error = system_error("waitpid", errno);
            if (waited == pid)
                result.exit_code = WIFEXITED(status) ? WEXITSTATUS(status)
                    : WIFSIGNALED(status) ? 128 + WTERMSIG(status) : -1;
            out.join();
            err.join();
            if (stdout_error)
            {
                if (result.error) (*result.error)["causes"].push_back(std::move(*stdout_error));
                else result.error = std::move(stdout_error);
            }
            if (stderr_error)
            {
                if (result.error) (*result.error)["causes"].push_back(std::move(*stderr_error));
                else result.error = std::move(stderr_error);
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
            result.error = {{"source", "Shell"}, {"operation", "run_native_process"},
                {"type", "exception"}, {"message", error.what()},
                {"data", nlohmann::json::array()}, {"causes", nlohmann::json::array()}};
        }
        return result;
    }
}
