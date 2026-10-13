#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include "detached.h"
#include "process_internal.h"
#include "network.h"

#include "../access/landlock_policy.h"
#include "../../error/error_schema.h"

#include <array>
#include <cerrno>
#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <string>
#include <system_error>
#include <vector>

#include <fcntl.h>
#include <linux/close_range.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

namespace sandbox::detail::process::linux
{
    namespace
    {
        struct launch_packet
        {
            pid_t process_id = -1;
            int stage = 0; // 1 = setsid; 2 = second fork
            int error = 0;
        };

        bool write_all(int fd, const void* data, std::size_t size) noexcept
        {
            const auto* bytes = static_cast<const char*>(data);
            std::size_t done = 0;
            while (done < size)
            {
                const ssize_t written = ::write(fd, bytes + done, size - done);
                if (written > 0) { done += static_cast<std::size_t>(written); continue; }
                if (written < 0 && errno == EINTR) continue;
                return false;
            }
            return true;
        }

        ssize_t read_packet(int fd, void* data, std::size_t size) noexcept
        {
            auto* bytes = static_cast<char*>(data);
            std::size_t done = 0;
            while (done < size)
            {
                const ssize_t received = ::read(fd, bytes + done, size - done);
                if (received > 0) { done += static_cast<std::size_t>(received); continue; }
                if (received < 0 && errno == EINTR) continue;
                return received < 0 ? -1 : static_cast<ssize_t>(done);
            }
            return static_cast<ssize_t>(done);
        }

        [[noreturn]] void report_failure(int fd, child_error_packet packet) noexcept
        {
            (void)write_all(fd, &packet, sizeof(packet));
            _exit(126);
        }

        [[noreturn]] void exec_detached(
            const detached_process_request& request,
            const process_config& config,
            int status_fd) noexcept
        {
            // No caller-owned streams survive the launch, even if the launcher
            // exits before the grandchild. No parent-death signal is installed.
            const int null_fd = ::open("/dev/null", O_RDWR | O_CLOEXEC);
            if (null_fd < 0)
                report_failure(status_fd, {child_error_stage::duplicate_stdin, errno});
            for (int destination = 0; destination <= 2; ++destination)
            {
                if (::dup2(null_fd, destination) < 0)
                    report_failure(status_fd, {
                        destination == 0 ? child_error_stage::duplicate_stdin
                            : destination == 1 ? child_error_stage::duplicate_stdout
                                : child_error_stage::duplicate_stderr,
                        errno});
            }
            if (null_fd > 2) ::close(null_fd);

            // Do not let a persistent child keep arbitrary caller FDs alive
            // (DB connections, agent IPC, sockets, inherited handles, etc.).
            // Mark them close-on-exec rather than closing Landlock's capability
            // directory FDs before its rules have been installed.
            if (::close_range(3u, ~0u, CLOSE_RANGE_CLOEXEC) != 0)
                report_failure(status_fd, {child_error_stage::close_extra_descriptors, errno});

            if (::chdir(request.working_directory.c_str()) < 0)
                report_failure(status_fd, {child_error_stage::change_directory, errno});

            const auto landlock = sandbox::detail::filesystem::linux::use_landlock(
                config.filesystem, request.allow_pty_devices);
            if (landlock)
            {
                child_error_packet failure{};
                failure.stage = child_error_stage::apply_landlock;
                failure.error = landlock.code;
                failure.detail = static_cast<std::uint32_t>(landlock.stage);
                failure.permission_index = landlock.permission_index == static_cast<std::size_t>(-1)
                    ? static_cast<std::uint32_t>(-1)
                    : static_cast<std::uint32_t>(landlock.permission_index);
                failure.cleanup_error = landlock.cleanup_code;
                failure.cleanup_detail = static_cast<std::uint32_t>(landlock.cleanup_stage);
                failure.native_result = landlock.native_result;
                report_failure(status_fd, failure);
            }

            const auto network = apply_network_policy(config.network);
            if (network)
                report_failure(status_fd, {child_error_stage::apply_network,
                    network.code, static_cast<std::uint32_t>(network.stage)});

            const std::string executable = request.executable.string();
            std::vector<char*> argv;
            argv.reserve(request.arguments.size() + 2);
            argv.push_back(const_cast<char*>(executable.c_str()));
            for (const auto& argument : request.arguments)
                argv.push_back(const_cast<char*>(argument.c_str()));
            argv.push_back(nullptr);
            ::execv(executable.c_str(), argv.data());
            report_failure(status_fd, {child_error_stage::execute, errno});
        }

        Error system_failure(const char* operation, int code)
        {
            return sandbox::detail::make_system_error(operation,
                {code, std::generic_category()});
        }
    }

    Result<detached_process_info> launch_detached(const detached_process_request& request)
    {
        process_request context;
        context.config = request.config;
        context.runtime_config = request.runtime_config;
        context.network = request.network;
        context.executable = request.executable;
        context.working_directory = request.working_directory;
        const auto permissions = use_process_config(context);

        // CLOEXEC on the status pipe provides exact exec acknowledgement:
        // successful exec closes it; a failing sandbox step writes its error.
        int launch_descriptors[2]{};
        if (::pipe2(launch_descriptors, O_CLOEXEC) != 0)
            return Result<detached_process_info>::failure(system_failure("pipe2(detached pid)", errno));
        unique_fd launch_read(launch_descriptors[0]);
        unique_fd launch_write(launch_descriptors[1]);

        int status_descriptors[2]{};
        if (::pipe2(status_descriptors, O_CLOEXEC) != 0)
            return Result<detached_process_info>::failure(system_failure("pipe2(detached status)", errno));
        unique_fd status_read(status_descriptors[0]);
        unique_fd status_write(status_descriptors[1]);

        const pid_t intermediate = ::fork();
        if (intermediate < 0)
            return Result<detached_process_info>::failure(system_failure("fork(detached launcher)", errno));
        if (intermediate == 0)
        {
            launch_read.reset();
            status_read.reset();
            if (::setsid() < 0)
            {
                const launch_packet failure{-1, 1, errno};
                (void)write_all(launch_write.get(), &failure, sizeof(failure));
                _exit(126);
            }
            const pid_t child = ::fork();
            if (child < 0)
            {
                const launch_packet failure{-1, 2, errno};
                (void)write_all(launch_write.get(), &failure, sizeof(failure));
                _exit(126);
            }
            if (child == 0)
            {
                launch_write.reset();
                exec_detached(request, permissions, status_write.get());
            }
            status_write.reset();
            const launch_packet packet{child, 0, 0};
            const bool reported = write_all(launch_write.get(), &packet, sizeof(packet));
            launch_write.reset();
            _exit(reported ? 0 : 126);
        }

        launch_write.reset();
        status_write.reset();

        launch_packet launch{};
        const ssize_t launch_size = read_packet(launch_read.get(), &launch, sizeof(launch));
        const int launch_read_errno = errno;
        launch_read.reset();
        int status = 0;
        pid_t reaped = -1;
        do { reaped = ::waitpid(intermediate, &status, 0); }
        while (reaped < 0 && errno == EINTR);
        if (reaped < 0)
            return Result<detached_process_info>::failure(system_failure("waitpid(detached launcher)", errno));
        if (launch_size != sizeof(launch))
            return Result<detached_process_info>::failure(launch_size < 0
                ? system_failure("read(detached pid)", launch_read_errno)
                : sandbox::detail::make_error("launch_detached", "protocol_error",
                    "Detached launcher returned an incomplete process identifier"));
        if (launch.stage != 0)
            return Result<detached_process_info>::failure(system_failure(
                launch.stage == 1 ? "setsid(detached)" : "fork(detached child)", launch.error));
        if (!WIFEXITED(status) || WEXITSTATUS(status) != 0 || launch.process_id <= 0)
            return Result<detached_process_info>::failure(sandbox::detail::make_error(
                "launch_detached", "protocol_error", "Detached launcher did not complete successfully"));

        child_error_packet setup_error{};
        const ssize_t setup_size = read_packet(status_read.get(), &setup_error, sizeof(setup_error));
        const int setup_read_errno = errno;
        if (setup_size == 0)
            return Result<detached_process_info>::success(detached_process_info{
                static_cast<std::uint64_t>(launch.process_id)});
        if (setup_size == sizeof(setup_error))
            return Result<detached_process_info>::failure(child_setup_error(setup_error, context, permissions));
        return Result<detached_process_info>::failure(setup_size < 0
            ? system_failure("read(detached child status)", setup_read_errno)
            : sandbox::detail::make_error("launch_detached", "protocol_error",
                "Detached child returned an incomplete setup result"));
    }
}
