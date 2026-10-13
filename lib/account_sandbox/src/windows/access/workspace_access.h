#pragma once
#include <filesystem>
#include <memory>
#include <string>
namespace account_sandbox::detail
{
struct workspace_access_state;
class workspace_access final
{
    std::unique_ptr<workspace_access_state> state_;
public:
    workspace_access(const std::filesystem::path& root, const std::wstring& user, const std::wstring& capability, bool low, bool persist);
    ~workspace_access();
    workspace_access(const workspace_access&) = delete;
    workspace_access& operator=(const workspace_access&) = delete;
};
}
