#pragma once
#include <filesystem>
#include <memory>
#include <string>
namespace account_sandbox::detail
{
struct write_deny_access_state;
class write_deny_access final
{
    std::unique_ptr<write_deny_access_state> state_;
public:
    write_deny_access(const std::filesystem::path& path, const std::wstring& capability, bool persistent = false);
    ~write_deny_access();
    write_deny_access(const write_deny_access&) = delete;
    write_deny_access& operator=(const write_deny_access&) = delete;
};
}
