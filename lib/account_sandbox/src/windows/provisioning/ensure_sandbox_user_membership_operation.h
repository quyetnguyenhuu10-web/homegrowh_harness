#pragma once
#include <filesystem>
#include <string>
namespace account_sandbox::provisioning::steps
{
    void ensure_sandbox_user_membership_operation(const std::wstring&, const std::wstring&);
}
