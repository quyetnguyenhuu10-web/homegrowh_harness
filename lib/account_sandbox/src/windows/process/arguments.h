#pragma once
#include <filesystem>
#include <memory>
#include <string>
#include <vector>
namespace account_sandbox::detail
{
struct runner_argument_file_state;
class runner_argument_file final
{
    std::unique_ptr<runner_argument_file_state> state_;
public:
    const std::filesystem::path path;
    runner_argument_file(const std::filesystem::path&, const std::wstring&, const std::wstring&, const std::vector<std::wstring>&);
    ~runner_argument_file();
};
std::vector<std::wstring> read_runner_arguments(const std::filesystem::path&, const std::filesystem::path&);
}
