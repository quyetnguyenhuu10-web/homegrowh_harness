#include "result_text.h"
#include <regex>
#include <sstream>
#include <string>

namespace tool_dispatcher::native
{
std::string strip_terminal_ansi(std::string_view text)
{
    // Identical CSI/OSC patterns used for the model projection, with no
    // effect on native command logs, live streams or stored UI results.
    static const std::regex csi("\x1b\\[[0-?]*[ -/]*[@-~]");
    static const std::regex osc("\x1b\\][^\x07\x1b]*(\x07|\x1b\\\\)");
    return std::regex_replace(std::regex_replace(std::string(text), osc, ""), csi, "");
}

namespace
{
using nlohmann::json;

void line(std::ostringstream& out, std::string_view label, const json& data, std::string_view key)
{
    const auto field = data.find(std::string(key));
    if (field == data.end())
        return;
    out << label << ": ";
    if (field->is_string())
        out << field->get_ref<const std::string&>();
    else if (field->is_null())
        out << "null";
    else
        out << field->dump();
    out << '\n';
}

void output_block(std::ostringstream& out, std::string_view label, const json& value, std::string_view key)
{
    const auto field = value.find(std::string(key));
    if (field == value.end() || !field->is_string())
        return;
    out << '\n' << label << ":\n";
    const auto& content = field->get_ref<const std::string&>();
    out << content;
    if (!content.empty() && content.back() != '\n')
        out << '\n';
}
void original_error(std::ostringstream& out, const json& command)
{
    const auto found = command.find("error");
    if (found == command.end() || !found->is_object())
        return;
    // The short labels remain useful, but must never replace the
    // native envelope (source, operation, type, message, data, causes).
    line(out, "error", *found, "type");
    line(out, "message", *found, "message");
    out << "originalError: " << found->dump() << '\n';
}
} // namespace

void format_terminal_result_for_model(std::string_view tool, nlohmann::json& value)
{
    if (!value.is_object())
        return;

    if (tool == "TerminalRun" && value.value("batch", false))
    {
        std::ostringstream text;
        line(text, "terminalId", value, "terminalId");
        line(text, "status", value, "status");
        line(text, "requested", value, "requested");
        line(text, "started", value, "started");
        line(text, "runningCount", value, "runningCount");
        line(text, "completedCount", value, "completedCount");
        line(text, "failed", value, "failed");
        if (value.contains("commands") && value.at("commands").is_array())
        {
            const auto& commands = value.at("commands");
            text << "commands: " << commands.size() << '\n';
            for (std::size_t position = 0; position < commands.size(); ++position)
            {
                const auto& command = commands.at(position);
                // Each command now identifies a distinct terminal, not
                // merely a command number within one shared terminal.
                text << "\n--- command " << (position + 1) << '/' << commands.size() << " ---\n";
                if (!command.is_object())
                    continue;
                line(text, "index", command, "index");
                line(text, "command", command, "command");
                line(text, "terminalId", command, "terminalId");
                line(text, "status", command, "status");
                line(text, "userMessage", command, "userMessage");
                line(text, "exitCode", command, "exitCode");
                line(text, "logPath", command, "logPath");
                if (!command.value("pty", value.value("pty", true)))
                {
                    output_block(text, "stdout", command, "stdout");
                    output_block(text, "stderr", command, "stderr");
                    if (command.value("outputTruncated", false))
                        text << "(Output truncated; read the command's logPath for full output.)\n";
                }
                original_error(text, command);
            }
        }
        value["modelText"] = strip_terminal_ansi(text.str());
        return;
    }
    if (tool == "TerminalInput")
    {
        std::ostringstream text;
        line(text, "terminalId", value, "terminalId");
        line(text, "status", value, "status");
        line(text, "queuedBytes", value, "queuedBytes");
        // Do not echo stdin payload; it may contain secret or control bytes.
        value["modelText"] = text.str();
        return;
    }

    // A command's location and state matter. Its transport identifiers,
    // polling internals and redundant null fields do not. Keep the full
    // structured value/output intact for the renderer and DB history.
    if (tool == "TerminalManager")
    {
        std::ostringstream text;
        line(text, "terminalId", value, "terminalId");
        const auto selected = value.find("terminalIds");
        if (selected != value.end() && selected->is_array())
            text << "terminals: " << selected->size() << '\n';
        const auto found = value.find("commands");
        if (found != value.end() && found->is_array())
        {
            text << "commands: " << found->size() << '\n';
            for (const auto& item : *found)
            {
                if (!item.is_object())
                    continue;
                text << '\n';
                if (selected != value.end())
                    line(text, "terminalId", item, "terminalId");
                line(text, "command", item, "command");
                line(text, "status", item, "status");
                line(text, "userMessage", item, "userMessage");
                line(text, "exitCode", item, "exitCode");
                if (item.contains("finishReason") && !item.at("finishReason").is_null())
                    line(text, "finish reason", item, "finishReason");
                // Model can read retained stdout by this actionable path.
                line(text, "logPath", item, "logPath");
            }
        }
        // A terminal remains a native status owner even after an explicit
        // TerminalKill has removed its log directory.
        const auto states = value.find("terminals");
        if (states != value.end() && states->is_array())
            for (const auto& terminal : *states)
            {
                if (!terminal.is_object())
                    continue;
                text << "\n";
                line(text, "terminalId", terminal, "terminalId");
                line(text, "status", terminal, "status");
                line(text, "running", terminal, "running");
                line(text, "exitCode", terminal, "exitCode");
                line(text, "logPath", terminal, "logPath");
            }
        if (value.contains("terminalId") && !value.contains("terminalIds"))
        {
            line(text, "status", value, "status");
            line(text, "running", value, "running");
            line(text, "exitCode", value, "exitCode");
        }
        value["modelText"] = strip_terminal_ansi(text.str());
        return;
    }

    std::ostringstream text;
    if (tool == "TerminalList")
    {
        const auto found = value.find("terminals");
        if (found != value.end() && found->is_array())
        {
            text << "terminals: " << found->size() << '\n';
            for (const auto& terminal : *found)
            {
                if (!terminal.is_object())
                    continue;
                text << '\n';
                line(text, "terminalId", terminal, "terminalId");
                line(text, "status", terminal, "status");
                if (!terminal.contains("status"))
                    line(text, "running", terminal, "running");
            }
        }
        else
            text << "terminals: 0\n";
        value["modelText"] = strip_terminal_ansi(text.str());
        return;
    }

    line(text, "terminalId", value, "terminalId");
    line(text, "status", value, "status");
    line(text, "userMessage", value, "userMessage");
    if (!value.contains("status"))
        line(text, "running", value, "running");
    line(text, "exitCode", value, "exitCode");
    // This is a valid read-tool target for retrieving full/late output.
    line(text, "logPath", value, "logPath");

    // Pipe-backed commands produce real stdout/stderr. Preserve separate
    // streams, exit code and the log pointer, including when still running.
    // PTY output remains in its command log/stream; never send ANSI screen
    // control sequences to the language model.
    if (value.value("pty", true) == false)
    {
        output_block(text, "stdout", value, "stdout");
        output_block(text, "stderr", value, "stderr");
        if (value.value("outputTruncated", false))
            text << "\n(Output truncated in tool result; read logPath for full output.)\n";
    }
    original_error(text, value);

    value["modelText"] = strip_terminal_ansi(text.str());
}
} // namespace tool_dispatcher::native
