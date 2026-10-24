#include "text_filter.h"
#include <algorithm>
#include <regex>

namespace sessions_v2::detail
{
    std::string strip_terminal_ansi(std::string_view text)
    {
        // Same CSI/OSC patterns used by lib/shell/src/strip_ansi.cpp.
        static const std::regex csi("\x1b\\[[0-?]*[ -/]*[@-~]");
        static const std::regex osc("\x1b\\][^\x07\x1b]*(\x07|\x1b\\\\)");
        return std::regex_replace(std::regex_replace(std::string(text), osc, ""), csi, "");
    }

    namespace
    {
        bool has_prefix(std::string_view text, std::string_view prefix)
        {
            return text.size() >= prefix.size() && text.substr(0, prefix.size()) == prefix;
        }

        std::string without_spinner(std::string_view line, bool& spinner)
        {
            static constexpr std::string_view frames[] = {
                "⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏",
                "⣾", "⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷",
                "◐", "◓", "◑", "◒", "◴", "◷", "◶", "◵"
            };
            spinner = false;
            auto start = line.find_first_not_of(" \t");
            if (start == std::string_view::npos) return {};
            const auto content = line.substr(start);
            if (content.size() == 1 && (content[0] == '|' || content[0] == '/'
                || content[0] == '-' || content[0] == '\\')) {
                spinner = true;
                return {};
            }
            for (const auto frame : frames) {
                if (!has_prefix(content, frame)) continue;
                const auto rest = content.substr(frame.size());
                if (!rest.empty() && rest.front() != ' ' && rest.front() != '\t') continue;
                spinner = true;
                const auto first = rest.find_first_not_of(" \t");
                return first == std::string_view::npos ? std::string{} : std::string(rest.substr(first));
            }
            return std::string(line);
        }

        void backspace_utf8(std::string& text)
        {
            if (text.empty()) return;
            do { text.pop_back(); }
            while (!text.empty() && (static_cast<unsigned char>(text.back()) & 0xc0) == 0x80);
        }
    }

    void TerminalLogTextFilter::finish_line(std::string& output)
    {
        bool spinner = false;
        auto line = without_spinner(line_, spinner);
        // A common spinner prints each animation frame with a newline rather
        // than carriage return. Keep its useful label only once.
        if (!line.empty() && !(spinner && last_was_spinner_ && line == last_line_)) {
            output += line;
            output.push_back('\n');
            last_line_ = std::move(line);
        } else if (!spinner && line.empty()) {
            output.push_back('\n');
            last_line_.clear();
        }
        last_was_spinner_ = spinner;
        line_.clear();
    }

    void TerminalLogTextFilter::append_character(char ch, std::string& output)
    {
        if (ch == '\r') {
            // Defer the decision until the next byte: CRLF is a normal
            // newline, whereas CR followed by text redraws a progress row.
            pending_cr_ = true;
        } else if (ch == '\n') {
            finish_line(output);
        } else if (ch == '\b' || ch == 0x7f) {
            backspace_utf8(line_);
        } else if (static_cast<unsigned char>(ch) >= 0x20 || ch == '\t') {
            line_.push_back(ch);
            // Bound a command printing a huge unbroken line. Regular lines
            // stay buffered until newline so repeated spinner frames vanish.
            if (line_.size() >= 65536) {
                output += line_;
                line_.clear();
            }
        }
    }

    std::string TerminalLogTextFilter::feed(std::string_view bytes)
    {
        std::string result;
        for (const char ch : bytes) {
            if (pending_cr_) {
                pending_cr_ = false;
                if (ch == '\n' && escape_ == Escape::none) {
                    finish_line(result);
                    continue;
                }
                line_.clear();
            }
            switch (escape_) {
            case Escape::none:
                if (ch == '\x1b') escape_ = Escape::start;
                else append_character(ch, result);
                break;
            case Escape::start:
                if (ch == '[') { csi_.clear(); escape_ = Escape::csi; }
                else if (ch == ']') escape_ = Escape::osc;
                else if (ch == 'P' || ch == '_' || ch == '^' || ch == 'X') escape_ = Escape::control_string;
                else escape_ = Escape::none;
                break;
            case Escape::csi:
                if (ch >= '@' && ch <= '~') {
                    if (ch == 'K' && (csi_.empty() || csi_ == "0" || csi_ == "2")) line_.clear();
                    if (ch == 'G' || ch == 'F') line_.clear();
                    csi_.clear();
                    escape_ = Escape::none;
                } else if (csi_.size() < 64) csi_.push_back(ch);
                else { csi_.clear(); escape_ = Escape::none; }
                break;
            case Escape::osc:
                if (ch == '\x07') escape_ = Escape::none;
                else if (ch == '\x1b') escape_ = Escape::osc_esc;
                break;
            case Escape::osc_esc:
                escape_ = ch == '\\' ? Escape::none : (ch == '\x1b' ? Escape::osc_esc : Escape::osc);
                break;
            case Escape::control_string:
                if (ch == '\x1b') escape_ = Escape::control_esc;
                break;
            case Escape::control_esc:
                escape_ = ch == '\\' ? Escape::none
                    : (ch == '\x1b' ? Escape::control_esc : Escape::control_string);
                break;
            }
        }
        return result;
    }

    std::string TerminalLogTextFilter::finish()
    {
        // An unterminated progress frame can still be the final useful output.
        std::string result;
        if (!line_.empty()) finish_line(result);
        pending_cr_ = false;
        escape_ = Escape::none;
        csi_.clear();
        return result;
    }
}
