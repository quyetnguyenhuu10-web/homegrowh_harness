#pragma once
#include <optional>
#include <nlohmann/json.hpp>
#include <tool_runtime/tool_runtime.h>
namespace tool_runtime::detail {
    struct prepared_call {
        nlohmann::json canonical;
        std::optional<nlohmann::json> definition;
        std::optional<Error> error;
    };
    nlohmann::json canonical_fallback(const nlohmann::json& source);
    prepared_call prepare_call(const nlohmann::json& source, const nlohmann::json& tool_definitions);
}
