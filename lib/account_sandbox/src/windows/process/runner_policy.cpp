#include "runner_policy.h"
#include "error/error.shared_leaf.h"
#include <charconv>

namespace account_sandbox::detail
{
    std::vector<std::wstring> encode_runner_request(const std::vector<std::wstring>& arguments,
        const std::vector<std::filesystem::path>& read_only,
        const std::vector<std::filesystem::path>& carveouts, const std::array<std::wstring, 4>& stdio_names,
        const std::filesystem::path& working_directory, std::uint16_t columns, std::uint16_t rows,
        const std::wstring& executable_path, const std::wstring& executable_pathext)
    {
        std::vector<std::wstring> output{L"HH_NATIVE_FS_4", std::to_wstring(read_only.size())};
        for (const auto& path : read_only) output.push_back(path.wstring());
        output.push_back(std::to_wstring(carveouts.size()));
        for (const auto& path : carveouts) output.push_back(path.wstring());
        for (const auto& name : stdio_names) output.push_back(name);
        output.push_back(working_directory.wstring());
        output.push_back(std::to_wstring(columns));
        output.push_back(std::to_wstring(rows));
        output.push_back(executable_path);
        output.push_back(executable_pathext);
        output.insert(output.end(), arguments.begin(), arguments.end());
        return output;
    }
    runner_request decode_runner_request(std::vector<std::wstring>&& values)
    {
        if (values.empty() || values[0] != L"HH_NATIVE_FS_4") invalid("Invalid native runner policy version");
        runner_request request;
        std::size_t position = 1;
        const auto paths = [&](std::vector<std::filesystem::path>& target) {
            if (position >= values.size()) invalid("Missing native runner policy path count");
            const auto& text = values[position++];
            if (text.empty() || text.find_first_not_of(L"0123456789") != std::wstring::npos)
                invalid("Invalid native runner policy path count");
            const auto count = std::stoull(text);
            if (count > values.size() - position) invalid("Truncated native runner policy paths");
            for (std::size_t i = 0; i < count; ++i) target.emplace_back(std::move(values[position++]));
        };
        paths(request.read_only);
        paths(request.carveouts);
        if (values.size() - position < request.stdio_names.size()) invalid("Truncated runner stdio declaration");
        for (auto& name : request.stdio_names) name = std::move(values[position++]);
        if (values.size() - position < 3) invalid("Truncated runner working directory / PTY declaration");
        request.working_directory = std::move(values[position++]);
        const auto dimension = [&]() {
            const auto& text = values[position++];
            if (text.empty() || text.find_first_not_of(L"0123456789") != std::wstring::npos)
                invalid("Invalid runner PTY dimension");
            const auto size = std::stoul(text);
            if (size > 32767) invalid("Runner PTY dimension exceeds 32767");
            return static_cast<std::uint16_t>(size);
        };
        request.columns = dimension(); request.rows = dimension();
        if ((request.columns == 0) != (request.rows == 0)) invalid("Incomplete runner PTY dimensions");
        if (values.size() - position < 2) invalid("Missing host command-discovery environment");
        request.executable_path = std::move(values[position++]);
        request.executable_pathext = std::move(values[position++]);
        for (; position < values.size(); ++position) request.arguments.push_back(std::move(values[position]));
        return request;
    }
}
