#pragma once
#include <filesystem>
#include <string>
#include <vector>
namespace shell::detail {
struct shell_spec { std::string name; std::filesystem::path executable; std::vector<std::string> args; };
struct shell_search { std::vector<shell_spec> options; std::vector<std::filesystem::path> checked; };
shell_search find_available_shells(const std::string&, const std::string&);
}
