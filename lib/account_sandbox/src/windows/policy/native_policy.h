#pragma once
#include <Windows.h>
#include <filesystem>
#include <vector>
#include <memory>
#include <cstddef>

namespace account_sandbox::detail
{
    struct security_environment_state;
    class security_environment final
    {
        std::unique_ptr<security_environment_state> state_;
    public:
        security_environment(const std::vector<std::byte>& specification,
            const std::filesystem::path& workspace);
        ~security_environment();
        [[nodiscard]] HANDLE get() const noexcept;
    };
}
