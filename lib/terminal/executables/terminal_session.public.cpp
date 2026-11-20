#include <terminal>
#include "terminal_pty.h"
#include "native_channel.h"
#include "channel_frame.h"

#include <nlohmann/json.hpp>

#include <exception>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
#include <system_error>

namespace
{
std::filesystem::path utf8_path(const std::string& value)
{
    return std::filesystem::path(std::u8string(reinterpret_cast<const char8_t*>(value.data()), value.size()));
}
nlohmann::json error_payload(std::string operation, const std::exception& error)
{
    // Preserve the native Error tree when a lib operation already returned
    // the six-field contract; do not flatten it into a new generic error.
    if (const auto* typed = dynamic_cast<const terminal::ErrorException*>(&error))
        return typed->error();
    nlohmann::json data = nlohmann::json::array();
    std::string type = "exception";
    if (const auto* system = dynamic_cast<const std::system_error*>(&error))
    {
        type = "system_error";
        data.push_back({{"code", system->code().value()}, {"category", system->code().category().name()}});
    }
    return {{"source", "terminal_session"},
            {"operation", std::move(operation)},
            {"type", type},
            {"message", error.what()},
            {"data", data},
            {"causes", nlohmann::json::array()}};
}

nlohmann::json dispatch(const nlohmann::json& request, terminal::pty& terminal,
                        const std::filesystem::path& native_history)
{
    if (!request.is_object() || !request.contains("action") || !request["action"].is_string())
        throw std::invalid_argument("terminal IPC request requires action");
    const auto action = request["action"].get<std::string>();
    if (action == "read")
        return terminal.read(request.at("cursor").get<std::uint64_t>(),
                             request.value("limit", std::size_t(32 * 1024)));
    if (action == "write")
    {
        const auto& command = request.at("command").get_ref<const std::string&>();
        if (command.empty() || request.contains("enter") || request.contains("ctrlC") ||
            request.contains("text"))
            throw std::invalid_argument("write requires nonempty command without legacy input options");
        const auto stop_before = request.value("stopBefore", nlohmann::json(true));
        if (!stop_before.is_boolean())
            throw std::invalid_argument("stopBefore must be boolean");
        std::string submitted(command);
        while (!submitted.empty() && (submitted.back() == '\r' || submitted.back() == '\n'))
            submitted.pop_back();
        if (submitted.empty())
            throw std::invalid_argument("terminal command cannot be only line terminators");
        submitted.push_back('\r');
        if (stop_before.get<bool>())
            terminal.send_ctrl_c();
        terminal.write(submitted);
        // Windows PowerShell 5.1 cannot reliably import PSReadLine in the
        // sandbox. Persist accepted commands ourselves, exclusively to
        // the history path already granted by Session. Other shells keep
        // their own configured history handling.
        if (!native_history.empty())
        {
            std::ofstream history(native_history, std::ios::app | std::ios::binary);
            if (!history)
                throw std::runtime_error("Could not open configured terminal history");
            history << command << '\n';
            history.flush();
            if (!history)
                throw std::runtime_error("Could not write configured terminal history");
        }
        return {{"bytes", command.size()}, {"stoppedBefore", stop_before.get<bool>()}};
    }
    if (action == "resize")
    {
        const auto columns = request.at("columns").get<int>();
        const auto rows = request.at("rows").get<int>();
        terminal.resize(columns, rows);
        return {{"columns", columns}, {"rows", rows}};
    }
    if (action == "kill")
    {
        terminal.kill();
        return {{"killed", true}};
    }
    if (action == "status")
        return terminal.status();
    throw std::invalid_argument("unknown terminal action");
}
} // namespace

int main(int argc, char** argv)
{
    try
    {
        if (argc != 2)
            throw std::invalid_argument("terminal_session requires one JSON bootstrap argument");
        const auto config = nlohmann::json::parse(argv[1]);
        terminal::launch parameters;
        parameters.executable = utf8_path(config.at("executable").get<std::string>());
        parameters.arguments = config.at("arguments").get<std::vector<std::string>>();
        std::filesystem::path native_history;
#if defined(_WIN32)
        const std::string shell = config.value("shell", std::string{});
        if ((shell == "pwsh" || shell == "powershell") && config.contains("history_file"))
        {
            const auto history = config.at("history_file").get<std::string>();
            if (history.empty())
                throw std::invalid_argument("Terminal history path must not be empty");
            std::string quoted;
            quoted.reserve(history.size() + 8);
            for (const char c : history)
            {
                quoted.push_back(c);
                if (c == '\'')
                    quoted.push_back('\'');
            }
            if (shell == "pwsh")
            {
                parameters.arguments.push_back("-NoExit");
                parameters.arguments.push_back("-Command");
                parameters.arguments.push_back("Set-PSReadLineOption -HistorySavePath '" + quoted + "'");
            }
            else
                native_history = utf8_path(history);
        }
#endif
        parameters.workdir = utf8_path(config.at("working_directory").get<std::string>());
        parameters.columns = config.value("columns", 120);
        parameters.rows = config.value("rows", 30);
        const auto endpoint = config.at("endpoint").get<std::string>();
        if (endpoint.empty())
            throw std::invalid_argument("terminal endpoint is required");

        // Publish IPC first. Starting ConPTY and a shell can block during
        // process initialization on Windows; if the pipe is created afterward,
        // Session may receive terminalId while no endpoint exists to connect to.
        // Pending requests are accepted after PTY startup completes.
        auto listener = terminal::detail::native_channel::listen(endpoint);
        auto terminal = terminal::pty::open(parameters);
        // Submit the first command inside the worker after creating the PTY.
        if (config.contains("command"))
            dispatch({{"action", "write"}, {"command", config.at("command")}, {"stopBefore", false}},
                     *terminal, native_history);
        while (true)
        {
            auto connection = listener.accept();
            bool killed = false;
            try
            {
                const auto request = terminal::detail::receive_frame(connection.get());
                const auto action = request.value("action", "");
                const auto value = dispatch(request, *terminal, native_history);
                killed = action == "kill";
                terminal::detail::send_frame(connection.get(),
                                             {{"ok", true}, {"value", value}, {"error", nullptr}});
            }
            catch (const std::exception& error)
            {
                // A caller may disconnect or its Agent Session may end while
                // this independent Terminal Session is still alive. Never let
                // a broken response pipe terminate the terminal worker.
                try
                {
                    terminal::detail::send_frame(connection.get(),
                                                 {{"ok", false},
                                                  {"value", nullptr},
                                                  {"error", error_payload("terminal_command", error)}});
                }
                catch (const std::exception&)
                {
                    // The client is gone; the next request has its own pipe.
                }
            }
            if (killed)
                break;
        }
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << nlohmann::json{{"error", error_payload("start_terminal_session", error)}}.dump() << '\n';
        return 1;
    }
}
