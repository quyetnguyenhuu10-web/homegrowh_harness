#pragma once
#include <filesystem>
#include <string>
namespace account_sandbox::provisioning::steps
{
    void set_local_account_password(const std::wstring&, const std::wstring&);
}
