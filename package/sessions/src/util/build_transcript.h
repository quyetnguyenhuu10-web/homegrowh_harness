#pragma once

#include <session_contract.h>

namespace sessions::detail
{
    sessions::Result<nlohmann::json> build_transcript(const nlohmann::json& message);
}
