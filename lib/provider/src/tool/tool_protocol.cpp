#include "tool_protocol.h"

namespace provider::tool_detail
{
    namespace
    {
        const nlohmann::json* step(const nlohmann::json& value, const PathStep& part)
        {
            if (part.kind == PathStep::Kind::key && value.is_object())
            {
                const auto found = value.find(part.key);
                return found == value.end() ? nullptr : &*found;
            }
            if (part.kind == PathStep::Kind::index && value.is_array() && part.index < value.size())
                return &value.at(part.index);
            return nullptr;
        }
    }
    const nlohmann::json* lookup(const nlohmann::json& value, const Path& path)
    {
        const auto* current = &value;
        for (const auto& part : path)
        {
            current = step(*current, part);
            if (current == nullptr) return nullptr;
        }
        return current;
    }
    void select(const nlohmann::json& value, const Path& path, std::size_t offset,
        std::vector<const nlohmann::json*>& items, std::vector<nlohmann::json>& malformed)
    {
        if (offset == path.size()) { items.push_back(&value); return; }
        const auto& part = path.at(offset);
        if (part.kind == PathStep::Kind::each)
        {
            if (value.is_array())
                for (const auto& item : value) select(item, path, offset + 1, items, malformed);
            else if (offset + 1 == path.size() && !value.is_null()) malformed.push_back(value);
        }
        else if (const auto* next = step(value, part)) select(*next, path, offset + 1, items, malformed);
    }
    nlohmann::json& field(nlohmann::json& call, Field target)
    {
        switch (target)
        {
            case Field::id: return call["id"];
            case Field::type: return call["type"];
            case Field::name: return call["function"]["name"];
            case Field::arguments: return call["function"]["arguments"];
        }
        return call;
    }
    const nlohmann::json* field(const nlohmann::json& call, Field target)
    {
        if (!call.is_object()) return nullptr;
        const char* key = nullptr;
        switch (target)
        {
            case Field::id: key = "id"; break;
            case Field::type: key = "type"; break;
            case Field::name: key = "name"; break;
            case Field::arguments: key = "arguments"; break;
        }
        const auto* container = &call;
        if (target == Field::name || target == Field::arguments)
        {
            const auto function = call.find("function");
            if (function == call.end() || !function->is_object()) return nullptr;
            container = &*function;
        }
        const auto found = container->find(key);
        return found == container->end() ? nullptr : &*found;
    }
    bool canonicalize(const Protocol& protocol, const nlohmann::json& call, nlohmann::json& canonical)
    {
        canonical = call;
        for (const auto required : protocol.required)
        {
            const auto* value = field(call, required);
            if (value == nullptr) return false;
            if (required == Field::arguments)
            {
                auto parsed = value->is_string()
                    ? nlohmann::json::parse(value->get_ref<const std::string&>(), nullptr, false) : *value;
                if (!parsed.is_object() && !parsed.is_array()) return false;
                field(canonical, required) = std::move(parsed);
            }
            else if (!value->is_string() || value->get_ref<const std::string&>().empty()
                || (required == Field::type && *value != "function")) return false;
        }
        return true;
    }
}
