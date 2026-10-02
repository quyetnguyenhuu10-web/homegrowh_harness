#pragma once
#include <nlohmann/json.hpp>
#include <ostream>
void emit_tool_protocol(std::ostream& output, const nlohmann::ordered_json& schema);
