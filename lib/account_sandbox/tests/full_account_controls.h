#pragma once
#include <account_sandbox>

namespace account_sandbox::test_controls
{
    void allow_outside_fixture(const std::filesystem::path& root);
    void normal_account_write(const account&, const std::filesystem::path& driver,
        const std::filesystem::path& target);
    int control_child(const std::filesystem::path& target);
}
