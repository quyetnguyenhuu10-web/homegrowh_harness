#include "output_tail.h"
#include <algorithm>
#include <cstddef>
namespace shell::detail {
        std::pair<std::string, bool> output_tail(const std::string& text, std::size_t max_output_bytes, std::size_t max_output_lines)
        {
            if (text.size() <= max_output_bytes && std::count(text.begin(), text.end(), '\n') < static_cast<long long>(max_output_lines))
                return {text, false};
            std::size_t start = text.size() > max_output_bytes ? text.size() - max_output_bytes : 0;
            const auto last_lines = std::count(text.begin() + static_cast<std::ptrdiff_t>(start), text.end(), '\n');
            if (last_lines >= static_cast<long long>(max_output_lines))
            {
                std::size_t remaining = max_output_lines;
                start = text.size();
                while (start > 0 && remaining > 0)
                    if (text[--start] == '\n') --remaining;
                if (start < text.size() && text[start] == '\n') ++start;
                if (text.size() - start > max_output_bytes)
                    start = text.size() - max_output_bytes;
            }
            while (start < text.size() && (static_cast<unsigned char>(text[start]) & 0xc0u) == 0x80u)
                ++start;
            return {text.substr(start), true};
        }
}
