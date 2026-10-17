#pragma once

#include <message_hub/message_hub.h>
#include <session_v2>

#include <nlohmann/json.hpp>
#include <type_traits>
#include <variant>

namespace sessions_v2_runtime {
inline nlohmann::json hub_diagnostic(const message_hub::DataValue& value) {
    return std::visit([](const auto& item) -> nlohmann::json {
        using T = std::decay_t<decltype(item)>;
        if constexpr (std::is_same_v<T, std::nullptr_t>) return nullptr;
        else if constexpr (std::is_same_v<T, message_hub::Bytes>) return nlohmann::json::binary(item);
        else if constexpr (std::is_same_v<T, message_hub::DataValue::Array>) {
            auto array = nlohmann::json::array();
            for (const auto& field : item) array.push_back(hub_diagnostic(field));
            return array;
        } else if constexpr (std::is_same_v<T, message_hub::DataValue::Object>) {
            auto object = nlohmann::json::object();
            for (const auto& [key, field] : item) object[key] = hub_diagnostic(field);
            return object;
        } else return item;
    }, value.value);
}

inline sessions_v2::Error hub_error(const message_hub::Error& value) {
    sessions_v2::Error out{value.source, value.operation, value.type, value.message, {}, {}};
    for (const auto& field : value.data) out.data.push_back(hub_diagnostic(field));
    for (const auto& cause : value.causes) out.causes.push_back(hub_error(cause));
    return out;
}
}
