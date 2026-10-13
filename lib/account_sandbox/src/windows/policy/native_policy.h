#pragma once
#include <Windows.h>
#include <filesystem>
#include <vector>
#include <memory>
#include <account_sandbox>
#include "windows/access/path.h"

namespace account_sandbox::detail
{
    struct security_environment_state;
    class security_environment final
    {
        std::unique_ptr<security_environment_state> state_;
    public:
        security_environment(const std::filesystem::path& workspace,
            const std::vector<std::filesystem::path>& read_only,
            const std::vector<std::filesystem::path>& carveouts, inspection_scope,
            network_access network = network_access::none);
        ~security_environment();
        [[nodiscard]] HANDLE get() const noexcept;
    };
    std::vector<std::byte> filesystem_specification(const std::filesystem::path& workspace,
        const std::vector<std::filesystem::path>& read_only,
        network_access network = network_access::none);
}
