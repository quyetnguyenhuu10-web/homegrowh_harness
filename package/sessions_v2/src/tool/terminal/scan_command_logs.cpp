#include "scan_command_logs.h"
#include <algorithm>
#include <fstream>
#include <stdexcept>
#include <vector>

namespace sessions_v2::detail
{
    nlohmann::json scan_command_logs(const std::filesystem::path& directory)
    {
        nlohmann::json commands = nlohmann::json::array();
        std::error_code error;
        if (!std::filesystem::exists(directory, error)) {
            if (error) throw std::filesystem::filesystem_error("exists(terminal_logs)", directory, error);
            return commands;
        }
        std::vector<std::filesystem::path> paths;
        for (const auto& entry : std::filesystem::directory_iterator(directory))
            if (entry.is_regular_file() && !entry.is_symlink() && entry.path().extension() == ".log")
                paths.push_back(entry.path());
        std::sort(paths.begin(), paths.end());
        for (const auto& path : paths) {
            std::ifstream stream(path, std::ios::binary);
            if (!stream) throw std::runtime_error("Unable to read terminal log metadata");
            std::string command_line, reason_line, status_line;
            if (!std::getline(stream, command_line) || !std::getline(stream, reason_line)
                || !std::getline(stream, status_line)
                || command_line.rfind("command: ", 0) != 0
                || reason_line.rfind("finish reason: ", 0) != 0
                || status_line.rfind("status: ", 0) != 0)
                throw std::runtime_error("Invalid terminal log metadata");
            auto command = nlohmann::json::parse(command_line.substr(9));
            if (!command.is_string()) throw std::runtime_error("Invalid terminal log command");
            const auto reason = reason_line.substr(15);
            const auto status = status_line.substr(8);
            if (status.rfind("running", 0) != 0 && status.rfind("completed", 0) != 0)
                throw std::runtime_error("Invalid terminal command status");
            commands.push_back({
                {"commandId", path.stem().string()},
                {"command", command},
                {"status", status.rfind("completed", 0) == 0 ? "completed" : "running"},
                {"finishReason", reason.rfind("Ctrl C", 0) == 0 ? nlohmann::json("Ctrl C") : nlohmann::json(nullptr)},
                {"logPath", path.string()}
            });
        }
        return commands;
    }
}
