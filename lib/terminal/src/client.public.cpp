#include <terminal>

#include "terminal_identity.h"


namespace terminal
{
    std::string make_id(const std::string& endpoint, std::uint64_t pid)
    {
        return detail::make_terminal_id(endpoint, pid);
    }

}
