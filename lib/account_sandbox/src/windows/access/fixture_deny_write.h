#pragma once
#include <filesystem>
#include <memory>
#include <string>
namespace account_sandbox::detail
{
struct fixture_deny_write_state;
class fixture_deny_write final
{
    std::unique_ptr<fixture_deny_write_state> state_;
public:
    fixture_deny_write(const std::filesystem::path& workspace, const std::filesystem::path& outside, const std::wstring& capability);
    ~fixture_deny_write();
    fixture_deny_write(const fixture_deny_write&) = delete;
    fixture_deny_write& operator=(const fixture_deny_write&) = delete;
};
}
