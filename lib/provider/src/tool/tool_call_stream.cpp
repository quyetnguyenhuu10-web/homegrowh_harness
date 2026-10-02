#include "tool_call_stream.h"
#include "error/capture.h"
#include <algorithm>
#include <limits>
#include <utility>

namespace provider
{
    namespace
    {
        using namespace tool_detail;
        Error state_error(const char* operation, const char* state)
        {
            return error_detail::make_error(operation, "state_error", "Tool stream cannot perform this operation",
                {{{"state", state}}});
        }
        Result<void> merge(nlohmann::json& target, const nlohmann::json& value, Merge operation,
            std::uint64_t index, Field member, const nlohmann::json& raw)
        {
            if (target.is_null() && operation != Merge::merge_object)
            { target = value; return Result<void>::success(); }
            switch (operation)
            {
                case Merge::replace: target = value; return Result<void>::success();
                case Merge::set_once:
                    if (target == value) return Result<void>::success();
                    break;
                case Merge::append:
                    if (target.is_string() && value.is_string())
                    {
                        target.get_ref<std::string&>() += value.get_ref<const std::string&>();
                        return Result<void>::success();
                    }
                    break;
                case Merge::merge_object:
                    if ((target.is_null() || target.is_object()) && value.is_object())
                    {
                        if (target.is_null()) target = nlohmann::json::object();
                        target.merge_patch(value);
                        return Result<void>::success();
                    }
                    break;
            }
            return Result<void>::failure(error_detail::make_error("parse_tool_stream", "protocol_error",
                "Tool fragment conflicts with its declared merge operation", {{{"tool_index", index},
                    {"field", static_cast<int>(member)}, {"merge", static_cast<int>(operation)},
                    {"previous", target}, {"fragment", value}, {"raw", raw}}}));
        }
    }
    ToolCallStream::ToolCallStream(std::unique_ptr<Impl>&& impl) noexcept : impl_(std::move(impl)) {}
    ToolCallStream::~ToolCallStream() = default;
    ToolCallStream::ToolCallStream(ToolCallStream&&) noexcept = default;
    ToolCallStream& ToolCallStream::operator=(ToolCallStream&&) noexcept = default;

    Result<ToolCallStream> ToolCallStream::create(Provider selected)
    {
        try
        {
            const auto* protocol = tool_detail::generated_tool_protocol(selected);
            if (protocol == nullptr) return Result<ToolCallStream>::failure(error_detail::make_error(
                "create_tool_stream", "configuration_error", "Provider has no generated tool profile",
                {{{"provider", static_cast<int>(selected)}}}));
            return Result<ToolCallStream>::success(ToolCallStream(std::make_unique<Impl>(*protocol)));
        }
        catch (...)
        {
            return Result<ToolCallStream>::failure(error_detail::capture_exception(
                std::current_exception(), "create_tool_stream", {{{"provider", static_cast<int>(selected)}}}));
        }
    }
    Result<void> ToolCallStream::Impl::update(const tool_detail::Rule& rule, const nlohmann::json& item)
    {
        const auto* identity = tool_detail::lookup(item, rule.identity);
        const bool numeric = identity != nullptr && identity->is_number_integer()
            && (identity->is_number_unsigned() || identity->get<std::int64_t>() >= 0);
        const bool named = identity != nullptr && identity->is_string() && !identity->get_ref<const std::string&>().empty();
        if (!item.is_object() || (!numeric && !named) || (protocol.order == tool_detail::Order::index && !numeric))
        {
            malformed.push_back(item);
            return Result<void>::success();
        }
        std::uint64_t index = 0;
        if (protocol.order == tool_detail::Order::index) index = identity->get<std::uint64_t>();
        else
        {
            const auto key = identity->dump();
            const auto found = identities.find(key);
            if (found != identities.end()) index = found->second;
            else
            {
                index = identities.size();
                identities.emplace(key, index);
            }
        }
        auto& entry = calls[index];
        if (!entry.frozen) entry.raw.push_back(item);
        for (const auto& mapping : rule.fields)
        {
            const auto* source = mapping.value ? &*mapping.value : tool_detail::lookup(item, mapping.path);
            if (source == nullptr || source->is_null()) continue;
            auto merged = merge(tool_detail::field(entry.call, mapping.target), *source, mapping.merge, index, mapping.target, item);
            if (!merged) return merged;
        }
        entry.ended = entry.ended || rule.end;
        return Result<void>::success();
    }
    Result<void> ToolCallStream::append(std::string_view event)
    {
        if (!impl_) return Result<void>::failure(state_error("parse_tool_stream", "moved"));
        if (impl_->failure) return Result<void>::failure(Error(*impl_->failure));
        if (impl_->consumed || impl_->eof) return Result<void>::failure(state_error("parse_tool_stream", impl_->consumed ? "consumed" : "eof"));
        try
        {
            const auto& ignored = impl_->protocol.ignore;
            if (std::find(ignored.begin(), ignored.end(), event) != ignored.end()) return Result<void>::success();
            const auto payload = nlohmann::json::parse(event);
            for (const auto& rule : impl_->protocol.rules)
            {
                if (rule.when)
                {
                    const auto* value = tool_detail::lookup(payload, rule.when->path);
                    if (value == nullptr || *value != rule.when->equals) continue;
                }
                std::vector<const nlohmann::json*> items;
                tool_detail::select(payload, rule.select, 0, items, impl_->malformed);
                for (const auto* item : items)
                {
                    auto result = impl_->update(rule, *item);
                    if (!result) { impl_->failure = std::move(*result.error); return Result<void>::failure(Error(*impl_->failure)); }
                }
            }
            // Freeze immediately, including when the caller has not read a snapshot yet.
            auto snapshot = impl_->collect(false);
            if (!snapshot) return Result<void>::failure(std::move(*snapshot.error));
            return Result<void>::success();
        }
        catch (...)
        {
            impl_->failure = error_detail::capture_exception(std::current_exception(), "parse_tool_stream", {{{"event", event}}});
            return Result<void>::failure(Error(*impl_->failure));
        }
    }
    Result<nlohmann::json> ToolCallStream::Impl::collect(bool final)
    {
        if (failure) return Result<nlohmann::json>::failure(Error(*failure));
        if (final && !eof)
        {
            if (!malformed.empty() && !calls.empty() && calls.rbegin()->first == (std::numeric_limits<std::uint64_t>::max)())
            {
                failure = error_detail::make_error("parse_tool_stream", "protocol_error", "Tool index overflow",
                    {{{"tool_index", calls.rbegin()->first}, {"malformed", malformed}}});
                return Result<nlohmann::json>::failure(Error(*failure));
            }
            auto next = calls.empty() ? 0 : calls.rbegin()->first + 1;
            for (auto& raw : malformed)
            {
                auto& entry = calls[next];
                entry.call = std::move(raw);
                if (next == (std::numeric_limits<std::uint64_t>::max)() && &raw != &malformed.back())
                {
                    failure = error_detail::make_error("parse_tool_stream", "protocol_error", "Tool index overflow",
                        {{{"tool_index", next}}});
                    return Result<nlohmann::json>::failure(Error(*failure));
                }
                if (next != (std::numeric_limits<std::uint64_t>::max)()) ++next;
            }
            malformed.clear();
            eof = true;
        }
        auto result = nlohmann::json::array();
        for (auto& [index, entry] : calls)
        {
            nlohmann::json canonical;
            const bool complete = tool_detail::canonicalize(protocol, entry.call, canonical);
            if (eof && complete && protocol.completion == tool_detail::Completion::explicit_end && !entry.ended)
            {
                failure = error_detail::make_error("parse_tool_stream", "protocol_error", "Tool stream ended before explicit tool end",
                    {{{"tool_index", index}, {"tool_call", entry.call}}});
                return Result<nlohmann::json>::failure(Error(*failure));
            }
            const bool ready = complete && (protocol.completion == tool_detail::Completion::complete_json || entry.ended);
            if (entry.frozen && (!complete || *entry.frozen != canonical))
            {
                failure = error_detail::make_error("parse_tool_stream", "protocol_error", "Tool call changed after becoming ready",
                    {{{"tool_index", index}, {"previous", *entry.frozen}, {"tool_call", entry.call}}});
                return Result<nlohmann::json>::failure(Error(*failure));
            }
            if (!entry.frozen && ready) { entry.frozen = std::move(canonical); entry.raw.clear(); }
            if (eof && !complete && !entry.raw.empty()) entry.call["provider_fragments"] = std::move(entry.raw);
            result.push_back({{"tool_index", index}, {"tool_call", entry.call}, {"ready", ready || eof}});
        }
        return Result<nlohmann::json>::success(std::move(result));
    }
    Result<nlohmann::json> ToolCallStream::snapshot(bool final)
    {
        if (!impl_) return Result<nlohmann::json>::failure(state_error("parse_tool_stream", "moved"));
        if (impl_->failure) return Result<nlohmann::json>::failure(Error(*impl_->failure));
        if (impl_->consumed) return Result<nlohmann::json>::failure(state_error("parse_tool_stream", "consumed"));
        try { return impl_->collect(final); }
        catch (...)
        {
            impl_->failure = error_detail::capture_exception(std::current_exception(), "parse_tool_stream");
            return Result<nlohmann::json>::failure(Error(*impl_->failure));
        }
    }
    Result<nlohmann::json> ToolCallStream::finish()
    {
        auto final = snapshot(true);
        if (!final) return final;
        try
        {
            auto result = nlohmann::json::array();
            for (auto& [index, entry] : impl_->calls) { (void)index; result.push_back(std::move(entry.call)); }
            impl_->consumed = true;
            return Result<nlohmann::json>::success(std::move(result));
        }
        catch (...)
        {
            impl_->failure = error_detail::capture_exception(std::current_exception(), "finish_tool_stream");
            return Result<nlohmann::json>::failure(Error(*impl_->failure));
        }
    }
}
