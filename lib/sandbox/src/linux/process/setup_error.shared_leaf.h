#pragma once
// @shared-leaf-reason: Enforcement leaves and Public fork/exec owners exchange exact native stage
// discriminants and one child-error packet before _exit can destroy the failing process.
// @shared-leaf-alternatives: Public-only enums cannot describe leaf return values; copying numeric stages
// would risk ABI drift, while merging network/Landlock operations couples independent enforcement
// capabilities.
#include <cstddef>
#include <cstdint>
namespace sandbox::detail::filesystem::linux
{
enum class landlock_error_stage : std::uint32_t
{
    none = 0,
    unsupported,
    query_abi,
    create_ruleset,
    inspect_path,
    open_path,
    add_rule,
    set_no_new_privileges,
    restrict_self,
    close_path,
    close_ruleset,
};

struct landlock_error
{
    int code = 0;
    landlock_error_stage stage = landlock_error_stage::none;
    std::size_t permission_index = static_cast<std::size_t>(-1);
    int cleanup_code = 0;
    landlock_error_stage cleanup_stage = landlock_error_stage::none;
    int native_result = 0;

    explicit operator bool() const noexcept { return code != 0 || stage != landlock_error_stage::none; }
};
} // namespace sandbox::detail::filesystem::linux
namespace sandbox::detail::process::linux
{
enum class network_error_stage : std::uint32_t
{
    none = 0,
    unsupported_architecture,
    set_no_new_privileges,
    install_filter,
};

struct network_error
{
    int code = 0;
    network_error_stage stage = network_error_stage::none;

    explicit operator bool() const noexcept { return code != 0 || stage != network_error_stage::none; }
};
enum class child_error_stage : std::uint32_t
{
    set_process_group = 1,
    set_parent_death_signal = 2,
    duplicate_stdin = 3,
    duplicate_stdout = 4,
    duplicate_stderr = 5,
    change_directory = 6,
    apply_landlock = 7,
    execute = 8,
    apply_network = 9,
    close_extra_descriptors = 10,
};

struct child_error_packet
{
    child_error_stage stage{};
    int error = 0;
    std::uint32_t detail = 0;
    std::uint32_t permission_index = static_cast<std::uint32_t>(-1);
    int cleanup_error = 0;
    std::uint32_t cleanup_detail = 0;
    int native_result = 0;
};
} // namespace sandbox::detail::process::linux
