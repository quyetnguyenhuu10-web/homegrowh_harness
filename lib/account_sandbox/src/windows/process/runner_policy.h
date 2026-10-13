#pragma once
#include <filesystem>
#include <string>
#include <vector>
#include <array>
#include <cstdint>

namespace account_sandbox::detail
{
    struct runner_request
    {
        std::vector<std::filesystem::path> read_only;
        std::vector<std::filesystem::path> carveouts;
        std::vector<std::wstring> arguments;
        std::array<std::wstring, 4> stdio_names;
        std::filesystem::path working_directory;
        std::uint16_t columns = 0, rows = 0;
        // Host command-discovery metadata only; not credentials or profile
        // variables. The child still runs with the sandbox user's OS token.
        std::wstring executable_path;
        std::wstring executable_pathext;
    };
    std::vector<std::wstring> encode_runner_request(const std::vector<std::wstring>& arguments,
        const std::vector<std::filesystem::path>& read_only,
        const std::vector<std::filesystem::path>& carveouts,
        const std::array<std::wstring, 4>& stdio_names = {},
        const std::filesystem::path& working_directory = {}, std::uint16_t columns = 0, std::uint16_t rows = 0,
        const std::wstring& executable_path = {}, const std::wstring& executable_pathext = {});
    runner_request decode_runner_request(std::vector<std::wstring>&& values);
}
