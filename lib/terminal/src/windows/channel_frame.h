#pragma once

#include <Windows.h>
#include <nlohmann/json.hpp>

namespace terminal::detail
{
    [[nodiscard]] nlohmann::json receive_frame(HANDLE handle);
    void send_frame(HANDLE handle, const nlohmann::json& message);
}
