#pragma once

#include <cstddef>
#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include <nlohmann/json.hpp>

namespace sessions::detail
{
    class ToolStreamParser final
    {
    public:
        void append(std::string_view event);
        nlohmann::json snapshot(bool final = false);
        nlohmann::json finish();

    private:
        struct Entry final
        {
            nlohmann::json call = nlohmann::json::object();
            nlohmann::json raw = nlohmann::json::array();
            std::optional<nlohmann::json> frozen;
        };

        void append_tool_call(const nlohmann::json& call);
        nlohmann::json collect(bool final);

        std::map<std::size_t, Entry> tool_calls_;
        std::vector<nlohmann::json> malformed_calls_;
        bool eof_ = false;
        bool consumed_ = false;
    };
}
