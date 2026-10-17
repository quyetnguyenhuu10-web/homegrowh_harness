#pragma once

#include <cstdint>
#include <string>

namespace terminal::detail
{
    struct terminal_identity
    {
        std::string endpoint;
        std::uint64_t owner_pid = 0;
    };

    [[nodiscard]] std::string make_terminal_id(const std::string& endpoint, std::uint64_t pid);
    [[nodiscard]] terminal_identity parse_terminal_id(const std::string& terminal_id);
}
