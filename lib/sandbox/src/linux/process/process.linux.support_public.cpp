#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include "process.linux.support_public.h"
#include "process_io.h"
#include "child_setup_error.h"
#include "network.h"
#include "../access/landlock_policy.h"
#include "../../process/process_config.h"
#include <sys/prctl.h>

#include "../../error/error.shared_leaf.h"

#include <cerrno>
#include <chrono>
#include <csignal>
#include <functional>
#include <optional>
#include <stop_token>
#include <system_error>
#include <thread>
#include <utility>
#include <vector>

#include <fcntl.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

namespace sandbox::detail::process::linux
{
using sandbox::detail::filesystem::linux::landlock_error;
using sandbox::detail::filesystem::linux::landlock_error_stage;
using sandbox::detail::filesystem::linux::use_landlock;
namespace
{
void write_child_error(int descriptor, child_error_stage stage, int error, std::uint32_t detail = 0,
                       std::uint32_t permission_index = static_cast<std::uint32_t>(-1), int cleanup_error = 0,
                       std::uint32_t cleanup_detail = 0, int native_result = 0) noexcept
{
    const child_error_packet packet{
        stage, error, detail, permission_index, cleanup_error, cleanup_detail, native_result,
    };
    const auto* data = reinterpret_cast<const char*>(&packet);
    std::size_t offset = 0;
    while (offset < sizeof(packet))
    {
        const ssize_t bytes = write(descriptor, data + offset, sizeof(packet) - offset);
        if (bytes > 0)
        {
            offset += static_cast<std::size_t>(bytes);
            continue;
        }
        if (bytes < 0 && errno == EINTR)
            continue;
        return;
    }
}
} // namespace
int child_exit_code(int status) noexcept
{
    if (WIFEXITED(status))
        return WEXITSTATUS(status);
    if (WIFSIGNALED(status))
        return 128 + WTERMSIG(status);
    return -1;
}
[[noreturn]] void run_child(const process_request& request, const process_config& selected,
                            pipe_pair& stdin_pipe, pipe_pair& stdout_pipe, pipe_pair& stderr_pipe,
                            pipe_pair& error_pipe) noexcept
{
    const int error_fd = error_pipe.write.get();

    if (setpgid(0, 0) != 0)
    {
        write_child_error(error_fd, child_error_stage::set_process_group, errno);
        _exit(126);
    }
    if (prctl(PR_SET_PDEATHSIG, SIGKILL) != 0)
    {
        write_child_error(error_fd, child_error_stage::set_parent_death_signal, errno);
        _exit(126);
    }

    if (dup2(stdin_pipe.read.get(), STDIN_FILENO) < 0)
    {
        write_child_error(error_fd, child_error_stage::duplicate_stdin, errno);
        _exit(126);
    }
    if (dup2(stdout_pipe.write.get(), STDOUT_FILENO) < 0)
    {
        write_child_error(error_fd, child_error_stage::duplicate_stdout, errno);
        _exit(126);
    }
    if (dup2(stderr_pipe.write.get(), STDERR_FILENO) < 0)
    {
        write_child_error(error_fd, child_error_stage::duplicate_stderr, errno);
        _exit(126);
    }

    stdin_pipe.read.reset();
    stdin_pipe.write.reset();
    stdout_pipe.read.reset();
    stdout_pipe.write.reset();
    stderr_pipe.read.reset();
    stderr_pipe.write.reset();
    error_pipe.read.reset();

    if (!request.working_directory.empty() && chdir(request.working_directory.c_str()) != 0)
    {
        write_child_error(error_fd, child_error_stage::change_directory, errno);
        _exit(126);
    }

    const landlock_error landlock_failure = use_landlock(selected.filesystem);
    if (landlock_failure)
    {
        write_child_error(error_fd, child_error_stage::apply_landlock, landlock_failure.code,
                          static_cast<std::uint32_t>(landlock_failure.stage),
                          landlock_failure.permission_index == static_cast<std::size_t>(-1)
                              ? static_cast<std::uint32_t>(-1)
                              : static_cast<std::uint32_t>(landlock_failure.permission_index),
                          landlock_failure.cleanup_code,
                          static_cast<std::uint32_t>(landlock_failure.cleanup_stage),
                          landlock_failure.native_result);
        _exit(126);
    }

    const network_error network_failure = apply_network_policy(selected.network);
    if (network_failure)
    {
        write_child_error(error_fd, child_error_stage::apply_network, network_failure.code,
                          static_cast<std::uint32_t>(network_failure.stage));
        _exit(126);
    }

    const std::string executable = request.executable.string();
    std::vector<std::string> argument_storage;
    argument_storage.reserve(1 + request.arguments.size());
    argument_storage.push_back(executable);
    for (const auto& argument : request.arguments)
        argument_storage.push_back(argument);

    std::vector<char*> argv;
    argv.reserve(argument_storage.size() + 1);
    for (std::string& argument : argument_storage)
        argv.push_back(argument.data());
    argv.push_back(nullptr);

    execv(executable.c_str(), argv.data());
    write_child_error(error_fd, child_error_stage::execute, errno);
    _exit(127);
}
} // namespace sandbox::detail::process::linux

namespace sandbox::detail::process::linux
{
namespace
{
volatile std::sig_atomic_t stop_requested = 0;

void request_stop(int) noexcept { stop_requested = 1; }

class joining_thread final
{
  public:
    template <typename Function, typename... Arguments>
    explicit joining_thread(Function&& function, Arguments&&... arguments)
        : thread_(std::forward<Function>(function), std::forward<Arguments>(arguments)...)
    {
    }

    joining_thread(const joining_thread&) = delete;
    joining_thread& operator=(const joining_thread&) = delete;

    ~joining_thread()
    {
        if (thread_.joinable())
        {
            if (input_stop_ != nullptr)
                input_stop_->request_stop();
            if (pid_ > 0 && kill(-pid_, SIGKILL) < 0 && errno != ESRCH && cleanup_error_ != nullptr &&
                *cleanup_error_ == 0)
                *cleanup_error_ = errno;
            thread_.join();
        }
    }

    void protect_on_unwind(std::stop_source& source, pid_t pid, int& error) noexcept
    {
        input_stop_ = &source;
        pid_ = pid;
        cleanup_error_ = &error;
    }

    void join()
    {
        if (thread_.joinable())
            thread_.join();
    }

  private:
    std::stop_source* input_stop_ = nullptr;
    pid_t pid_ = -1;
    int* cleanup_error_ = nullptr;
    std::thread thread_;
};

class signal_scope final
{
  public:
    signal_scope() = default;

    [[nodiscard]] Result<void> install()
    {
        struct sigaction action{};
        action.sa_handler = request_stop;
        sigemptyset(&action.sa_mask);

        if (sigaction(SIGTERM, &action, &old_term_) != 0)
        {
            return Result<void>::failure(sandbox::detail::make_system_error(
                "sigaction(SIGTERM)", std::error_code(errno, std::generic_category())));
        }
        term_installed_ = true;

        if (sigaction(SIGINT, &action, &old_int_) != 0)
        {
            const int error = errno;
            Error primary = sandbox::detail::make_system_error(
                "sigaction(SIGINT)", std::error_code(error, std::generic_category()));
            if (sigaction(SIGTERM, &old_term_, nullptr) != 0)
            {
                Error cleanup = sandbox::detail::make_system_error(
                    "sigaction(SIGTERM restore)", std::error_code(errno, std::generic_category()));
                term_installed_ = false;
                return Result<void>::failure(sandbox::detail::make_error(
                    "install_signal_handlers", "operation_failed",
                    "installing SIGINT handler failed and SIGTERM rollback also failed", nullptr,
                    {std::move(primary), std::move(cleanup)}));
            }
            term_installed_ = false;
            return Result<void>::failure(std::move(primary));
        }
        int_installed_ = true;
        return Result<void>::success();
    }

    signal_scope(const signal_scope&) = delete;
    signal_scope& operator=(const signal_scope&) = delete;

    ~signal_scope() { (void)close(); }

    [[nodiscard]] std::optional<Error> close()
    {
        std::optional<Error> failure;
        if (int_installed_)
        {
            int_installed_ = false;
            if (sigaction(SIGINT, &old_int_, nullptr) != 0)
            {
                failure = sandbox::detail::make_system_error("sigaction(SIGINT restore)",
                                                             std::error_code(errno, std::generic_category()));
            }
        }
        if (term_installed_)
        {
            term_installed_ = false;
            if (sigaction(SIGTERM, &old_term_, nullptr) != 0)
            {
                sandbox::detail::merge_error(
                    failure,
                    sandbox::detail::make_system_error("sigaction(SIGTERM restore)",
                                                       std::error_code(errno, std::generic_category())),
                    "restore_signal_handlers", "multiple signal handler restore operations failed");
            }
        }
        return failure;
    }

  private:
    struct sigaction old_term_{};
    struct sigaction old_int_{};
    bool term_installed_ = false;
    bool int_installed_ = false;
};

class child_process_guard final
{
  public:
    child_process_guard(pid_t pid, int* kill_error, int* wait_error) noexcept
        : pid_(pid), kill_error_(kill_error), wait_error_(wait_error)
    {
    }

    child_process_guard(const child_process_guard&) = delete;
    child_process_guard& operator=(const child_process_guard&) = delete;

    ~child_process_guard()
    {
        if (!active_ || pid_ <= 0)
            return;

        if (kill(-pid_, SIGKILL) != 0 && errno != ESRCH && kill_error_ != nullptr)
        {
            *kill_error_ = errno;
        }
        int status = 0;
        int waited = 0;
        do
        {
        } while ((waited = waitpid(pid_, &status, 0)) < 0 && errno == EINTR);
        if (waited < 0 && errno != ECHILD && wait_error_ != nullptr)
            *wait_error_ = errno;
    }

    void release() noexcept { active_ = false; }

  private:
    pid_t pid_ = -1;
    int* kill_error_ = nullptr;
    int* wait_error_ = nullptr;
    bool active_ = true;
};

Error attach_child_guard_cleanup_error(Error primary, int kill_error, int wait_error)
{
    if (kill_error == 0 && wait_error == 0)
        return primary;

    std::vector<Error> causes;
    causes.reserve(3);
    causes.push_back(std::move(primary));
    if (kill_error != 0)
    {
        causes.push_back(sandbox::detail::make_system_error(
            "kill(SIGKILL)", std::error_code(kill_error, std::generic_category())));
    }
    if (wait_error != 0)
    {
        causes.push_back(sandbox::detail::make_system_error(
            "waitpid(child_guard)", std::error_code(wait_error, std::generic_category())));
    }

    return sandbox::detail::make_error("abort_child_process", "operation_failed",
                                       "sandbox child cleanup failed while unwinding another failure",
                                       nullptr, std::move(causes));
}

void merge_failure(std::optional<Error>& destination, Error error)
{
    if (!destination)
    {
        destination = std::move(error);
        return;
    }

    std::vector<Error> causes;
    causes.reserve(2);
    causes.push_back(std::move(*destination));
    causes.push_back(std::move(error));
    destination =
        sandbox::detail::make_error("run_process", "operation_failed",
                                    "multiple sandbox process operations failed", nullptr, std::move(causes));
}
} // namespace

process_results run(const process_request& request)
{
    process_results result;
    process_config selected = use_process_config(request);

    if (request.stop_token.stop_requested())
    {
        result.state.cancelled = true;
        return result;
    }

    auto stdin_pipe_result = create_pipe();
    if (stdin_pipe_result.error)
    {
        result.state.final_error = std::move(*stdin_pipe_result.error);
        return result;
    }
    pipe_pair stdin_pipe = std::move(*stdin_pipe_result.value);

    auto stdout_pipe_result = create_pipe();
    if (stdout_pipe_result.error)
    {
        result.state.final_error = std::move(*stdout_pipe_result.error);
        return result;
    }
    pipe_pair stdout_pipe = std::move(*stdout_pipe_result.value);

    auto stderr_pipe_result = create_pipe();
    if (stderr_pipe_result.error)
    {
        result.state.final_error = std::move(*stderr_pipe_result.error);
        return result;
    }
    pipe_pair stderr_pipe = std::move(*stderr_pipe_result.value);

    auto error_pipe_result = create_pipe();
    if (error_pipe_result.error)
    {
        result.state.final_error = std::move(*error_pipe_result.error);
        return result;
    }
    pipe_pair error_pipe = std::move(*error_pipe_result.value);

    stop_requested = 0;
    signal_scope signals;
    auto signal_install = signals.install();
    if (signal_install.error)
    {
        result.state.final_error = std::move(*signal_install.error);
        return result;
    }

    const auto close_signals = [&]()
    {
        if (auto error = signals.close())
            merge_failure(result.state.final_error, std::move(*error));
    };

    const pid_t pid = fork();
    if (pid < 0)
    {
        result.state.final_error =
            sandbox::detail::make_system_error("fork", std::error_code(errno, std::generic_category()));
        close_signals();
        return result;
    }
    if (pid == 0)
    {
        run_child(request, selected, stdin_pipe, stdout_pipe, stderr_pipe, error_pipe);
    }

    int child_guard_kill_error = 0;
    int child_guard_wait_error = 0;
    child_process_guard child_guard(pid, &child_guard_kill_error, &child_guard_wait_error);
    result.state.started = true;
    stdin_pipe.read.reset();
    stdout_pipe.write.reset();
    stderr_pipe.write.reset();
    error_pipe.write.reset();
    setpgid(pid, pid);

    const auto fail_parent_setup = [&](const char* operation, int error)
    {
        Error primary =
            sandbox::detail::make_system_error(operation, std::error_code(error, std::generic_category()));
        std::vector<Error> cleanup_errors;

        if (kill(-pid, SIGKILL) != 0 && errno != ESRCH)
        {
            cleanup_errors.push_back(sandbox::detail::make_system_error(
                "kill(SIGKILL)", std::error_code(errno, std::generic_category())));
        }

        int waited = 0;
        do
        {
            waited = waitpid(pid, nullptr, 0);
        } while (waited < 0 && errno == EINTR);
        if (waited < 0 && errno != ECHILD)
        {
            cleanup_errors.push_back(sandbox::detail::make_system_error(
                "waitpid(after setup failure)", std::error_code(errno, std::generic_category())));
        }

        child_guard.release();
        result.state.terminated = true;
        if (cleanup_errors.empty())
        {
            result.state.final_error = std::move(primary);
            return;
        }

        std::vector<Error> causes;
        causes.reserve(1 + cleanup_errors.size());
        causes.push_back(std::move(primary));
        for (Error& cleanup : cleanup_errors)
            causes.push_back(std::move(cleanup));
        result.state.final_error = sandbox::detail::make_error(
            "abort_process_after_setup_failure", "operation_failed",
            "sandbox process setup failed and cleanup also failed", nullptr, std::move(causes));
    };

    const int current_flags = fcntl(error_pipe.read.get(), F_GETFL, 0);
    if (current_flags < 0)
    {
        const int error = errno;
        fail_parent_setup("fcntl(F_GETFL)", error);
        close_signals();
        return result;
    }
    if (fcntl(error_pipe.read.get(), F_SETFL, current_flags | O_NONBLOCK) != 0)
    {
        const int error = errno;
        fail_parent_setup("fcntl(F_SETFL)", error);
        close_signals();
        return result;
    }

    sandbox::detail::io_failure<int> stdin_error{0};
    sandbox::detail::io_failure<int> stdout_error{0};
    sandbox::detail::io_failure<int> stderr_error{0};
    std::stop_source input_stop;
    joining_thread stdin_writer(write_pipe, std::move(stdin_pipe.write), std::cref(request),
                                std::ref(stdin_error), input_stop.get_token());
    stdin_writer.protect_on_unwind(input_stop, pid, child_guard_kill_error);
    joining_thread stdout_reader(read_pipe, std::move(stdout_pipe.read), std::ref(result.stdout_text),
                                 std::ref(stdout_error), std::cref(request.stdout_sink));
    stdout_reader.protect_on_unwind(input_stop, pid, child_guard_kill_error);
    joining_thread stderr_reader(read_pipe, std::move(stderr_pipe.read), std::ref(result.stderr_text),
                                 std::ref(stderr_error), process_request::output_sink{});
    stderr_reader.protect_on_unwind(input_stop, pid, child_guard_kill_error);

    child_error_packet child_setup_failure{};
    bool child_setup_error_received = false;
    const auto consume_child_setup_error = [&]()
    {
        if (child_setup_error_received || error_pipe.read.get() < 0)
            return;
        const ssize_t bytes = read(error_pipe.read.get(), &child_setup_failure, sizeof(child_setup_failure));
        if (bytes == static_cast<ssize_t>(sizeof(child_setup_failure)))
        {
            child_setup_error_received = true;
            merge_failure(result.state.final_error,
                          child_setup_error(child_setup_failure, request, selected));
            return;
        }
        if (bytes > 0)
        {
            child_setup_error_received = true;
            merge_failure(result.state.final_error,
                          sandbox::detail::make_error(
                              "child_setup_error_pipe", "protocol_error",
                              "sandbox child setup error packet was incomplete",
                              {{{"bytes", bytes},
                                {"expected_bytes", sizeof(child_setup_failure)},
                                {"packet", std::vector<unsigned char>(
                                               reinterpret_cast<const unsigned char*>(&child_setup_failure),
                                               reinterpret_cast<const unsigned char*>(&child_setup_failure) +
                                                   bytes)}}}));
            return;
        }
        if (bytes < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)
        {
            child_setup_error_received = true;
            merge_failure(result.state.final_error, sandbox::detail::make_system_error(
                                                        "read(child_setup_error_pipe)",
                                                        std::error_code(errno, std::generic_category())));
        }
    };

    const auto terminate_child = [&]()
    {
        if (kill(-pid, SIGKILL) != 0 && errno != ESRCH)
        {
            const int error = errno;
            merge_failure(
                result.state.final_error,
                sandbox::detail::make_system_error("kill", std::error_code(error, std::generic_category())));
        }
        result.state.terminated = true;
    };

    const auto wait_for_child = [&](int& status)
    {
        pid_t waited = -1;
        do
        {
            waited = waitpid(pid, &status, 0);
        } while (waited < 0 && errno == EINTR);
        if (waited < 0)
        {
            const int error = errno;
            merge_failure(result.state.final_error,
                          sandbox::detail::make_system_error(
                              "waitpid(after termination)", std::error_code(error, std::generic_category())));
        }
        return waited == pid;
    };

    const auto deadline = std::chrono::steady_clock::now() +
                          (request.timeout.count() <= 0 ? std::chrono::milliseconds(1) : request.timeout);

    int status = 0;
    bool exit_status_available = false;
    for (;;)
    {
        consume_child_setup_error();
        const pid_t waited = waitpid(pid, &status, WNOHANG);
        if (waited == pid)
        {
            exit_status_available = true;
            break;
        }
        if (waited < 0 && errno != EINTR)
        {
            merge_failure(result.state.final_error,
                          sandbox::detail::make_system_error(
                              "waitpid", std::error_code(errno, std::generic_category())));
            terminate_child();
            exit_status_available = wait_for_child(status);
            break;
        }

        const bool io_failed = stdin_error.failed() || stdout_error.failed() || stderr_error.failed();
        if (request.stop_token.stop_requested() || io_failed)
        {
            result.state.cancelled = request.stop_token.stop_requested();
            result.state.os_error_before_termination =
                collect_io_errors(stdin_error, stdout_error, stderr_error);
            terminate_child();
            exit_status_available = wait_for_child(status);
            break;
        }

        if (stop_requested != 0)
        {
            const auto signal = stop_requested;
            merge_failure(result.state.final_error,
                          sandbox::detail::make_error("process_cancel", "cancelled",
                                                      "Sandbox process received a stop signal",
                                                      {{"signal", signal}}));
            terminate_child();
            exit_status_available = wait_for_child(status);
            break;
        }

        if (std::chrono::steady_clock::now() >= deadline)
        {
            result.state.timed_out = true;
            result.state.os_error_before_termination =
                collect_io_errors(stdin_error, stdout_error, stderr_error);
            terminate_child();
            exit_status_available = wait_for_child(status);
            break;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }

    child_guard.release();
    consume_child_setup_error();
    error_pipe.read.reset();
    if (exit_status_available)
        result.state.exit_code = child_exit_code(status);
    input_stop.request_stop();
    stdin_writer.join();
    stdout_reader.join();
    stderr_reader.join();
    if (auto io_failure = collect_io_errors(stdin_error, stdout_error, stderr_error,
                                            result.state.os_error_before_termination))
    {
        merge_failure(result.state.final_error, std::move(*io_failure));
    }
    if (child_guard_kill_error != 0)
    {
        merge_failure(result.state.final_error,
                      sandbox::detail::make_system_error(
                          "kill(SIGKILL, thread cleanup)",
                          std::error_code(child_guard_kill_error, std::generic_category())));
    }
    if (child_guard_wait_error != 0)
    {
        merge_failure(
            result.state.final_error,
            sandbox::detail::make_system_error(
                "waitpid(child_guard)", std::error_code(child_guard_wait_error, std::generic_category())));
    }
    close_signals();
    return result;
}
} // namespace sandbox::detail::process::linux
