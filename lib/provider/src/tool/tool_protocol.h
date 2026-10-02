#pragma once
#include <provider>
#include <cstddef>
#include <optional>
#include <string>
#include <vector>

namespace provider::tool_detail
{
    struct PathStep final
    {
        enum class Kind { key, index, each };
        Kind kind;
        std::string key;
        std::size_t index = 0;
    };
    using Path = std::vector<PathStep>;
    enum class Field { id, type, name, arguments };
    enum class Merge { set_once, replace, append, merge_object };
    enum class Completion { complete_json, explicit_end };
    enum class Order { index, first_seen };
    struct FieldRule final
    {
        Field target;
        Path path;
        std::optional<nlohmann::json> value;
        Merge merge;
    };
    struct Predicate final { Path path; nlohmann::json equals; };
    struct Rule final
    {
        Path select;
        Path identity;
        std::optional<Predicate> when;
        std::vector<FieldRule> fields;
        bool end = false;
    };
    struct Protocol final
    {
        std::vector<std::string> ignore;
        Order order;
        std::vector<Rule> rules;
        Completion completion;
        std::vector<Field> required;
    };
    const Protocol* generated_tool_protocol(Provider selected);
    const nlohmann::json* lookup(const nlohmann::json& value, const Path& path);
    void select(const nlohmann::json& value, const Path& path, std::size_t offset,
        std::vector<const nlohmann::json*>& items, std::vector<nlohmann::json>& malformed);
    nlohmann::json& field(nlohmann::json& call, Field target);
    const nlohmann::json* field(const nlohmann::json& call, Field target);
    bool canonicalize(const Protocol& protocol, const nlohmann::json& call, nlohmann::json& canonical);
}
