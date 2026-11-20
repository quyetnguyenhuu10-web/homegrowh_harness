#pragma once

#if defined(_WIN32)
#include <Windows.h>
#endif
#include <nlohmann/json.hpp>

namespace terminal::detail
{
#if defined(_WIN32)
[[nodiscard]] nlohmann::json receive_frame(HANDLE handle);
void send_frame(HANDLE handle, const nlohmann::json& message);
#else
[[nodiscard]] nlohmann::json receive_frame(int fd);
void send_frame(int fd, const nlohmann::json& message);
#endif
} // namespace terminal::detail
