#pragma once

#include <computer_use_v2>
#include <nlohmann/json.hpp>
#include <cstdint>
#include <string>
#include <vector>

namespace computer_use_cli::codec
{
nlohmann::json reference_json(const computer_use_v2::ElementRef& value);
nlohmann::json window_json(const computer_use_v2::Window& value);
std::string base64_png(const std::vector<std::uint8_t>& bytes);
} // namespace computer_use_cli::codec
