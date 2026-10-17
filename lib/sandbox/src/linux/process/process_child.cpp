#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include "process_internal.h"
#include "network.h"

#include "../../error/error_schema.h"
#include "../access/landlock_policy.h"

#include <cerrno>
#include <csignal>
#include <cstddef>
#include <cstdint>
#include <string>
#include <system_error>
#include <utility>
#include <vector>

#include <sys/prctl.h>
#include <sys/wait.h>
#include <unistd.h>

namespace sandbox::detail::process::linux
{
    using sandbox::detail::filesystem::linux::landlock_error;
    using sandbox::detail::filesystem::linux::landlock_error_stage;
    using sandbox::detail::filesystem::linux::use_landlock;
    namespace
    {
        const char* network_operation(network_error_stage stage) noexcept
        {
            switch (stage)
            {
            case network_error_stage::set_no_new_privileges:
                return "prctl(PR_SET_NO_NEW_PRIVS, network)";
            case network_error_stage::install_filter:
                return "prctl(PR_SET_SECCOMP)";
            case network_error_stage::unsupported_architecture:
                return "seccomp(network unsupported)";
            case network_error_stage::none:
                break;
            }
            return "apply_network_policy";
        }

        const char* landlock_operation(landlock_error_stage stage) noexcept
        {
            switch (stage)
            {
            case landlock_error_stage::unsupported:
                return "landlock(unsupported)";
            case landlock_error_stage::query_abi:
                return "landlock_create_ruleset(query_abi)";
            case landlock_error_stage::create_ruleset:
                return "landlock_create_ruleset";
            case landlock_error_stage::inspect_path:
                return "lstat(landlock_path)";
            case landlock_error_stage::open_path:
                return "open(landlock_path)";
            case landlock_error_stage::add_rule:
                return "landlock_add_rule";
            case landlock_error_stage::set_no_new_privileges:
                return "prctl(PR_SET_NO_NEW_PRIVS)";
            case landlock_error_stage::restrict_self:
                return "landlock_restrict_self";
            case landlock_error_stage::close_path:
                return "close(landlock_path)";
            case landlock_error_stage::close_ruleset:
                return "close(landlock_ruleset)";
            case landlock_error_stage::none:
                break;
            }
            return "apply_landlock";
        }

        bool landlock_stage_uses_path(landlock_error_stage stage) noexcept
        {
            return stage == landlock_error_stage::inspect_path
                || stage == landlock_error_stage::open_path
                || stage == landlock_error_stage::add_rule
                || stage == landlock_error_stage::close_path;
        }

        void write_child_error(
            int descriptor,
            child_error_stage stage,
            int error,
            std::uint32_t detail = 0,
            std::uint32_t permission_index = static_cast<std::uint32_t>(-1),
            int cleanup_error = 0,
            std::uint32_t cleanup_detail = 0,
            int native_result = 0) noexcept
        {
            const child_error_packet packet{
                stage,
                error,
                detail,
                permission_index,
                cleanup_error,
                cleanup_detail,
                native_result,
            };
            const auto* data = reinterpret_cast<const char*>(&packet);
            std::size_t offset = 0;
            while (offset < sizeof(packet))
            {
                const ssize_t bytes = write(
                    descriptor,
                    data + offset,
                    sizeof(packet) - offset);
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
    }

    Error child_setup_error(
        const child_error_packet& packet,
        const process_request& request,
        const process_config& selected)
    {
        const auto system_error = [&](const char* operation)
        {
            Error error = sandbox::detail::make_system_error(
                operation,
                std::error_code(packet.error, std::generic_category()));
            error.data.push_back({
                {"stage", static_cast<std::uint32_t>(packet.stage)},
            });
            return error;
        };

        switch (packet.stage)
        {
        case child_error_stage::set_process_group:
            return system_error("setpgid");
        case child_error_stage::set_parent_death_signal:
            return system_error("prctl(PR_SET_PDEATHSIG)");
        case child_error_stage::close_extra_descriptors:
            return system_error("close_range(CLOSE_RANGE_CLOEXEC)");
        case child_error_stage::duplicate_stdin:
            return system_error("dup2(stdin)");
        case child_error_stage::duplicate_stdout:
            return system_error("dup2(stdout)");
        case child_error_stage::duplicate_stderr:
            return system_error("dup2(stderr)");
        case child_error_stage::change_directory:
            return sandbox::detail::make_system_error(
                "chdir",
                std::error_code(packet.error, std::generic_category()),
                request.working_directory);
        case child_error_stage::apply_landlock:
        {
            const auto make_landlock_failure = [&](int code, std::uint32_t detail)
            {
                const auto stage = static_cast<landlock_error_stage>(detail);
                const bool has_path = landlock_stage_uses_path(stage)
                    && packet.permission_index
                        != static_cast<std::uint32_t>(-1)
                    && packet.permission_index < selected.filesystem.size();
                Error error = has_path
                    ? sandbox::detail::make_system_error(
                        landlock_operation(stage),
                        std::error_code(code, std::generic_category()),
                        selected.filesystem[packet.permission_index].path)
                    : sandbox::detail::make_system_error(
                        landlock_operation(stage),
                        std::error_code(code, std::generic_category()));
                error.data.push_back({
                    {"landlock_stage", detail},
                    {"permission_index", packet.permission_index},
                });
                if (stage == landlock_error_stage::query_abi
                    || stage == landlock_error_stage::unsupported)
                {
                    if (code == 0)
                    {
                        error.type = stage == landlock_error_stage::unsupported
                            ? "dependency_error" : "protocol_error";
                        error.message = stage == landlock_error_stage::unsupported
                            ? "Landlock syscall support is unavailable in this build"
                            : "Landlock returned an invalid ABI version";
                        error.data.front().erase("code");
                        error.data.front().erase("category");
                    }
                    if (stage == landlock_error_stage::query_abi)
                        error.data.push_back({{"native_result", packet.native_result}});
                }
                return error;
            };

            Error primary = make_landlock_failure(packet.error, packet.detail);
            if (packet.cleanup_error == 0)
                return primary;

            Error cleanup = make_landlock_failure(
                packet.cleanup_error,
                packet.cleanup_detail);
            return sandbox::detail::make_error(
                "apply_landlock",
                "operation_failed",
                "Landlock setup failed and cleanup also failed",
                nullptr,
                {std::move(primary), std::move(cleanup)});
        }
        case child_error_stage::apply_network:
        {
            const auto stage = static_cast<network_error_stage>(packet.detail);
            if (stage == network_error_stage::unsupported_architecture)
            {
                return sandbox::detail::make_error(
                    "apply_network_policy",
                    "dependency_error",
                    "Linux network sandbox is unsupported on this architecture",
                    {{"network_stage", packet.detail}});
            }
            Error error = sandbox::detail::make_system_error(
                network_operation(stage),
                std::error_code(packet.error, std::generic_category()));
            error.data.push_back({
                {"network_stage", packet.detail},
                {"network_access", static_cast<std::uint32_t>(selected.network)},
            });
            return error;
        }
        case child_error_stage::execute:
            return sandbox::detail::make_system_error(
                "execv",
                std::error_code(packet.error, std::generic_category()),
                request.executable);
        }

        return sandbox::detail::make_error(
            "child_setup_error_pipe",
            "protocol_error",
            "sandbox child returned an unknown setup error stage",
            {{{"stage", static_cast<std::uint32_t>(packet.stage)},
              {"code", packet.error}}});
    }

    int child_exit_code(int status) noexcept
    {
        if (WIFEXITED(status))
            return WEXITSTATUS(status);
        if (WIFSIGNALED(status))
            return 128 + WTERMSIG(status);
        return -1;
    }

    [[noreturn]] void run_child(
        const process_request& request,
        const process_config& selected,
        pipe_pair& stdin_pipe,
        pipe_pair& stdout_pipe,
        pipe_pair& stderr_pipe,
        pipe_pair& error_pipe) noexcept
    {
        const int error_fd = error_pipe.write.get();

        if (setpgid(0, 0) != 0)
        {
            write_child_error(
                error_fd,
                child_error_stage::set_process_group,
                errno);
            _exit(126);
        }
        if (prctl(PR_SET_PDEATHSIG, SIGKILL) != 0)
        {
            write_child_error(
                error_fd,
                child_error_stage::set_parent_death_signal,
                errno);
            _exit(126);
        }

        if (dup2(stdin_pipe.read.get(), STDIN_FILENO) < 0)
        {
            write_child_error(
                error_fd,
                child_error_stage::duplicate_stdin,
                errno);
            _exit(126);
        }
        if (dup2(stdout_pipe.write.get(), STDOUT_FILENO) < 0)
        {
            write_child_error(
                error_fd,
                child_error_stage::duplicate_stdout,
                errno);
            _exit(126);
        }
        if (dup2(stderr_pipe.write.get(), STDERR_FILENO) < 0)
        {
            write_child_error(
                error_fd,
                child_error_stage::duplicate_stderr,
                errno);
            _exit(126);
        }

        stdin_pipe.read.reset();
        stdin_pipe.write.reset();
        stdout_pipe.read.reset();
        stdout_pipe.write.reset();
        stderr_pipe.read.reset();
        stderr_pipe.write.reset();
        error_pipe.read.reset();

        if (!request.working_directory.empty()
            && chdir(request.working_directory.c_str()) != 0)
        {
            write_child_error(
                error_fd,
                child_error_stage::change_directory,
                errno);
            _exit(126);
        }

        const landlock_error landlock_failure = use_landlock(selected.filesystem);
        if (landlock_failure)
        {
            write_child_error(
                error_fd,
                child_error_stage::apply_landlock,
                landlock_failure.code,
                static_cast<std::uint32_t>(landlock_failure.stage),
                landlock_failure.permission_index
                    == static_cast<std::size_t>(-1)
                    ? static_cast<std::uint32_t>(-1)
                    : static_cast<std::uint32_t>(
                        landlock_failure.permission_index),
                landlock_failure.cleanup_code,
                static_cast<std::uint32_t>(
                    landlock_failure.cleanup_stage),
                landlock_failure.native_result);
            _exit(126);
        }

        const network_error network_failure = apply_network_policy(selected.network);
        if (network_failure)
        {
            write_child_error(
                error_fd,
                child_error_stage::apply_network,
                network_failure.code,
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
        write_child_error(
            error_fd,
            child_error_stage::execute,
            errno);
        _exit(127);
    }
}
