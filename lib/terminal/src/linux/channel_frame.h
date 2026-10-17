#pragma once

#include <nlohmann/json.hpp>

namespace terminal::detail
{
    [[nodiscard]] nlohmann::json receive_frame(int fd);
    void send_frame(int fd, const nlohmann::json& message);
}
