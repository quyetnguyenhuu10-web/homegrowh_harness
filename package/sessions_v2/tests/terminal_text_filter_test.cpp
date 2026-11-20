#include <tool/terminal/process.h>
#include <tool/terminal/result_text.h>
#include <stdexcept>
#include <iostream>
#include <string>

namespace
{
void check(bool condition, const char* message)
{
    if (!condition)
        throw std::runtime_error(message);
}
} // namespace

int main()
{
    using sessions_v2::detail::strip_terminal_ansi;
    using sessions_v2::detail::TerminalLogTextFilter;
    try
    {
        const std::string source = "\x1b[31mred\x1b[0m\n\x1b]0;terminal\x07";
        check(strip_terminal_ansi(source) == "red\n", "Shell-compatible CSI/OSC stripping failed");
        check(source.find("\x1b[31m") != std::string::npos,
              "Model projection must not modify the original ANSI source");
        // A program may intentionally print XML, including CLIXML-shaped
        // content. Terminal text processing must not delete XML by pattern;
        // PowerShell progress suppression happens at its native host instead.
        constexpr std::string_view literal_xml =
            "#< CLIXML\n<Objs><Obj S=\"user\">genuine XML</Obj></Objs>\n";
        check(strip_terminal_ansi(literal_xml) == literal_xml,
              "Model ANSI cleanup removed legitimate XML text");
        TerminalLogTextFilter xml_log;
        check(xml_log.feed(literal_xml) == literal_xml && xml_log.finish().empty(),
              "Terminal log scrubber removed legitimate XML text");

        TerminalLogTextFilter normal;
        std::string output;
        output += normal.feed("first\r");
        output += normal.feed("\nsecond\nthird");
        output += normal.finish();
        check(output == "first\nsecond\nthird\n", "Split CRLF removed actual log lines");

        TerminalLogTextFilter spinner;
        std::string rendered;
        rendered += spinner.feed("\x1b[?25l\x1b[31mStarted\x1b[0m\r");
        rendered += spinner.feed("|\r/\r-\r\\\r\x1b[2K\x1b[32mDone\x1b[0m\r\n");
        rendered += spinner.feed("⠋ Installing dependencies\n⠙ Installing dependencies\n");
        rendered += spinner.feed("⠹ Installing dependencies\n");
        rendered += spinner.feed("\x1b]0;my title\x1b");
        rendered += spinner.feed("\\Next line\x1b[36m!\x1b[0m\n");
        rendered += spinner.finish();
        check(rendered == "Done\nInstalling dependencies\nNext line!\n",
              "TerminalRun log contains old spinner frames, ANSI or repeated labels");
        check(rendered.find('\x1b') == std::string::npos, "TerminalRun log still contains escape bytes");

        TerminalLogTextFilter split;
        std::string split_result;
        split_result += split.feed("\x1b[");
        split_result += split.feed("91mcolored\x1b]");
        split_result += split.feed("0;title\x07\n");
        split_result += split.feed("hello\b!\r\n");
        split_result += split.finish();
        check(split_result == "colored\nhell!\n", "Split ANSI/backspace handling changed visible text");

        TerminalLogTextFilter multiline;
        auto words = multiline.feed("one\ntwo\nthird\n");
        words += multiline.finish();
        check(words == "one\ntwo\nthird\n", "Normal non-spinner output was lost");

        std::cout << "Terminal ANSI-only model projection and TerminalRun incremental log filter PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << "Terminal filter FAIL: " << error.what() << '\n';
        return 1;
    }
}
