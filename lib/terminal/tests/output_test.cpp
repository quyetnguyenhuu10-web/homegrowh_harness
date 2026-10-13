#include "terminal_pty.h"

#include <stdexcept>
#include <string>
#include <iostream>

int main()
{
    try
    {
        terminal::output_store store;
        store.append("abc\xC3\xA9" "xyz");
        const auto first = store.read(0, 4);
        if (first.at("output") != "abc" || first.at("cursor") != 3)
            throw std::runtime_error("read split a UTF-8 code point or advanced too far");
        const auto second = store.read(3, 4);
        if (second.at("output") != "\xC3\xA9" "xy" || second.at("cursor") != 7)
            throw std::runtime_error("limited continuation lost output");
        const auto last = store.read(7, 4);
        if (last.at("output") != "z" || last.at("cursor") != 8)
            throw std::runtime_error("final read advanced incorrectly");
        if (store.read(8, 4).at("output") != "")
            throw std::runtime_error("exhausted cursor reread bytes");
        terminal::output_store streaming;
        streaming.append("x\xF0\x9F");
        const auto partial = streaming.read(0, 1024);
        if (partial.at("output") != "x" || partial.at("cursor") != 1)
            throw std::runtime_error("Streaming cursor consumed incomplete UTF-8 bytes");
        streaming.append("\x98\x80");
        const auto completed = streaming.read(1, 1024);
        if (completed.at("output") != "\xF0\x9F\x98\x80" || completed.at("cursor") != 5)
            throw std::runtime_error("Streaming continuation lost Unicode output");
        terminal::output_store invalid_tail;
        invalid_tail.append("\xF0\x9F");
        invalid_tail.finish();
        if (invalid_tail.read(0, 1024).at("cursor") != 2)
            throw std::runtime_error("Finished output left an invalid UTF-8 tail unreadable");
        store.append(std::string(256 * 1024, 'q'));
        const auto retained = store.read(0, 4);
        if (retained.at("truncated") != false || retained.at("output") != "abc")
            throw std::runtime_error("buffer truncated before reaching 4 MiB");
        store.append(std::string(4 * 1024 * 1024, 'q'));
        const auto truncated = store.read(0, 4);
        if (truncated.at("truncated") != true || truncated.at("output") != "qqqq"
            || truncated.at("baseCursor") != 8 + 256 * 1024)
            throw std::runtime_error("buffer truncation was not preserved");

        std::cout << "Terminal output limit, cursor, UTF-8 and truncation PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
