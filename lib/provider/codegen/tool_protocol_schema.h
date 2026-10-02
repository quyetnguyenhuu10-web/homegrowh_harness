#pragma once
#include "../src/error/error.h"
provider::Result<void> validate_tool_profiles(const nlohmann::ordered_json& schema);
