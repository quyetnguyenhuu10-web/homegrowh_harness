#include "child_setup_error.h"
#include "../../error/error.shared_leaf.h"
#include <system_error>
#include <utility>
namespace sandbox::detail::process::linux
{
using sandbox::detail::filesystem::linux::landlock_error;
using sandbox::detail::filesystem::linux::landlock_error_stage;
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
    return stage == landlock_error_stage::inspect_path || stage == landlock_error_stage::open_path ||
           stage == landlock_error_stage::add_rule || stage == landlock_error_stage::close_path;
}
} // namespace
Error child_setup_error(const child_error_packet& packet, const process_request& request,
                        const process_config& selected)
{
    const auto system_error = [&](const char* operation)
    {
        Error error = sandbox::detail::make_system_error(
            operation, std::error_code(packet.error, std::generic_category()));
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
            "chdir", std::error_code(packet.error, std::generic_category()), request.working_directory);
    case child_error_stage::apply_landlock:
    {
        const auto make_landlock_failure = [&](int code, std::uint32_t detail)
        {
            const auto stage = static_cast<landlock_error_stage>(detail);
            const bool has_path = landlock_stage_uses_path(stage) &&
                                  packet.permission_index != static_cast<std::uint32_t>(-1) &&
                                  packet.permission_index < selected.filesystem.size();
            Error error =
                has_path
                    ? sandbox::detail::make_system_error(landlock_operation(stage),
                                                         std::error_code(code, std::generic_category()),
                                                         selected.filesystem[packet.permission_index].path)
                    : sandbox::detail::make_system_error(landlock_operation(stage),
                                                         std::error_code(code, std::generic_category()));
            error.data.push_back({
                {"landlock_stage", detail},
                {"permission_index", packet.permission_index},
            });
            if (stage == landlock_error_stage::query_abi || stage == landlock_error_stage::unsupported)
            {
                if (code == 0)
                {
                    error.type =
                        stage == landlock_error_stage::unsupported ? "dependency_error" : "protocol_error";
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

        Error cleanup = make_landlock_failure(packet.cleanup_error, packet.cleanup_detail);
        return sandbox::detail::make_error("apply_landlock", "operation_failed",
                                           "Landlock setup failed and cleanup also failed", nullptr,
                                           {std::move(primary), std::move(cleanup)});
    }
    case child_error_stage::apply_network:
    {
        const auto stage = static_cast<network_error_stage>(packet.detail);
        if (stage == network_error_stage::unsupported_architecture)
        {
            return sandbox::detail::make_error("apply_network_policy", "dependency_error",
                                               "Linux network sandbox is unsupported on this architecture",
                                               {{"network_stage", packet.detail}});
        }
        Error error = sandbox::detail::make_system_error(
            network_operation(stage), std::error_code(packet.error, std::generic_category()));
        error.data.push_back({
            {"network_stage", packet.detail},
            {"network_access", static_cast<std::uint32_t>(selected.network)},
        });
        return error;
    }
    case child_error_stage::execute:
        return sandbox::detail::make_system_error(
            "execv", std::error_code(packet.error, std::generic_category()), request.executable);
    }

    return sandbox::detail::make_error(
        "child_setup_error_pipe", "protocol_error", "sandbox child returned an unknown setup error stage",
        {{{"stage", static_cast<std::uint32_t>(packet.stage)}, {"code", packet.error}}});
}
} // namespace sandbox::detail::process::linux
