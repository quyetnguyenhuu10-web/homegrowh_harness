#pragma once
#include <filesystem>
#include <string>
namespace account_sandbox::provisioning::steps
{
    bool ensure_read_execute_root_operation(const std::filesystem::path&, const std::wstring&);
}
