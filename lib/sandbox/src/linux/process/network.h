#pragma once

#include <sandbox>

#include <cstdint>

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

        explicit operator bool() const noexcept
        {
            return code != 0 || stage != network_error_stage::none;
        }
    };

    [[nodiscard]] network_error apply_network_policy(
        network_access access) noexcept;
}