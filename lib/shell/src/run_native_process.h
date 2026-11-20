#pragma once
#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <optional>
#include <string>
#include <vector>
#include <nlohmann/json.hpp>
namespace shell::detail
{
enum class command_line_mode
{
    argv,
    cmd_command
};
struct ProcessOutcome
{
    bool stdout_truncated = false;
    bool stderr_truncated = false;
    std::int64_t exit_code = -1;
    std::optional<nlohmann::json> error;
    std::string stdout_text;
    std::string stderr_text;
    bool timed_out = false;
};
ProcessOutcome run_native_process(const std::filesystem::path&, const std::vector<std::string>&,
                                  const std::filesystem::path&, std::size_t,
                                  command_line_mode = command_line_mode::argv);
} // namespace shell::detail
