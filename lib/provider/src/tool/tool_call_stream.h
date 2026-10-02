#pragma once
#include "tool_protocol.h"
#include <cstdint>
#include <map>

namespace provider
{
    struct ToolCallStream::Impl final
    {
        struct Entry final
        {
            nlohmann::json call = nlohmann::json::object();
            nlohmann::json raw = nlohmann::json::array();
            std::optional<nlohmann::json> frozen;
            bool ended = false;
        };
        explicit Impl(const tool_detail::Protocol& value) : protocol(value) {}
        const tool_detail::Protocol& protocol;
        std::map<std::uint64_t, Entry> calls;
        std::map<std::string, std::uint64_t> identities;
        std::vector<nlohmann::json> malformed;
        std::optional<Error> failure;
        bool eof = false;
        bool consumed = false;
        Result<void> update(const tool_detail::Rule& rule, const nlohmann::json& item);
        Result<nlohmann::json> collect(bool final);
    };
}
