#pragma once
#include <string>
#include <string_view>

namespace sessions_v2::detail
{
    // Matches the Shell DSL's model-only ANSI cleanup. Never apply this to
    // stored tool results, stream deltas or UI/DB events.
    std::string strip_terminal_ansi(std::string_view text);

    // TerminalRun's existing command log is readable text rather than an ANSI
    // playback stream. Incremental parsing survives split escape sequences and
    // redraw frames while the original bytes remain available to live clients.
    class TerminalLogTextFilter final
    {
        enum class Escape { none, start, csi, osc, osc_esc, control_string, control_esc };
        Escape escape_ = Escape::none;
        std::string csi_;
        std::string line_;
        std::string last_line_;
        bool pending_cr_ = false;
        bool last_was_spinner_ = false;

        void finish_line(std::string& output);
        void append_character(char character, std::string& output);
    public:
        std::string feed(std::string_view bytes);
        std::string finish();
    };
}
