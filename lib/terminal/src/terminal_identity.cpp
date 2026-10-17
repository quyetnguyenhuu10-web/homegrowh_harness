#include "terminal_identity.h"

#include <charconv>
#include <stdexcept>
#include <string_view>
#include <system_error>

namespace terminal::detail
{
    std::string make_terminal_id(const std::string& endpoint, std::uint64_t pid)
    {
        if (endpoint.empty() || endpoint.find('_') != std::string::npos || pid == 0)
            throw std::invalid_argument("invalid terminal endpoint or PID");
        return endpoint + "_p" + std::to_string(pid);
    }

    terminal_identity parse_terminal_id(const std::string& terminal_id)
    {
        const auto marker = terminal_id.rfind("_p");
        if (marker == std::string::npos || marker == 0 || marker + 2 == terminal_id.size())
            throw std::invalid_argument("invalid terminal identifier");
        const auto digits = std::string_view(terminal_id).substr(marker + 2);
        std::uint64_t owner_pid = 0;
        const auto parsed = std::from_chars(digits.data(), digits.data() + digits.size(), owner_pid);
        if (parsed.ec != std::errc{} || parsed.ptr != digits.data() + digits.size()
            || owner_pid == 0)
            throw std::invalid_argument("invalid terminal PID in identifier");
        return {terminal_id.substr(0, marker), owner_pid};
    }
}
