#pragma once

#include <cstddef>
#include <filesystem>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <vector>

#include <nlohmann/json.hpp>

namespace sessions_v2::detail
{
    class ToolStreamParser final
    {
    public:
        explicit ToolStreamParser(std::string_view endpoint_url);
        ToolStreamParser(std::string_view endpoint_url, const std::filesystem::path& rule_directory);

        void append(std::string_view event);
        bool is_tool_event(std::string_view event) const;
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

        // This parser owns the selected stream rule JSON. The rule-loading leaf
        // runs only from the public parser implementation, never another leaf.
        nlohmann::json rule_;
        std::map<std::size_t, Entry> tool_calls_;
        std::vector<nlohmann::json> malformed_calls_;
        std::size_t completed_item_index_ = 0;
        std::set<std::string> completed_ids_;
        bool stream_finish_seen_ = false;
        bool eof_ = false;
        bool consumed_ = false;
    };
}
