#pragma once

// Session-owned API contracts. Only Session's internal HTTP adapter depends
// on model_protocol; this public header never pulls a transport library in.
#include <secrets>

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <stop_token>
#include <utility>
#include <variant>

namespace sessions
{
    using Error = secrets::Error;

    template<class T> struct Result
    {
        std::optional<T> value;
        std::optional<Error> error;
        static Result success(T&& value) { return {std::move(value), std::nullopt}; }
        static Result failure(Error&& error) { return {std::nullopt, std::move(error)}; }
        explicit operator bool() const noexcept { return value.has_value() && !error.has_value(); }
    };
    template<> struct Result<void>
    {
        std::optional<std::monostate> value;
        std::optional<Error> error;
        static Result success() { return {std::monostate{}, std::nullopt}; }
        static Result failure(Error&& error) { return {std::nullopt, std::move(error)}; }
        explicit operator bool() const noexcept { return value.has_value() && !error.has_value(); }
    };

    struct EventSink
    {
        void* context = nullptr;
        Result<void> (*on_event)(void*, std::string&&) = nullptr;
        Result<void> (*on_finished)(void*) = nullptr;
        std::stop_token stop_token;
    };

    // Resolved from URL protocol rules. Not a selector for HTTP transport:
    // all Session requests go through model_protocol::endpoint_client.
    enum class TransportProvider { openai, deepseek, bonsai };

    inline Result<TransportProvider> transport_from_name(std::string_view name)
    {
        if (name == "openai") return Result<TransportProvider>::success(TransportProvider::openai);
        if (name == "deepseek") return Result<TransportProvider>::success(TransportProvider::deepseek);
        if (name == "bonsai") return Result<TransportProvider>::success(TransportProvider::bonsai);
        return Result<TransportProvider>::failure(Error{
            "sessions", "transport_from_name", "validation_error",
            "Unsupported transport provider", {{{"transport_provider", std::string(name)}}}, {}});
    }

    struct OpenAIUsage
    {
        struct PromptTokensDetails
        {
            std::optional<std::uint64_t> audio_tokens;
            std::optional<std::uint64_t> cache_write_tokens;
            std::optional<std::uint64_t> cached_tokens;
            std::optional<std::uint64_t> image_tokens;
            std::optional<std::uint64_t> text_tokens;
        };
        struct CompletionTokensDetails
        {
            std::optional<std::uint64_t> accepted_prediction_tokens;
            std::optional<std::uint64_t> audio_tokens;
            std::optional<std::uint64_t> reasoning_tokens;
            std::optional<std::uint64_t> rejected_prediction_tokens;
            std::optional<std::uint64_t> text_tokens;
        };
        std::uint64_t completion_tokens = 0;
        std::uint64_t prompt_tokens = 0;
        std::uint64_t total_tokens = 0;
        std::optional<PromptTokensDetails> prompt_tokens_details;
        std::optional<CompletionTokensDetails> completion_tokens_details;
    };

    struct DeepSeekUsage
    {
        struct PromptTokensDetails { std::optional<std::uint64_t> cached_tokens; };
        struct CompletionTokensDetails { std::optional<std::uint64_t> reasoning_tokens; };
        std::uint64_t completion_tokens = 0;
        std::uint64_t prompt_tokens = 0;
        std::optional<PromptTokensDetails> prompt_tokens_details;
        std::uint64_t prompt_cache_hit_tokens = 0;
        std::uint64_t prompt_cache_miss_tokens = 0;
        std::uint64_t total_tokens = 0;
        std::optional<CompletionTokensDetails> completion_tokens_details;
    };

    struct BonsaiUsage
    {
        std::uint64_t cache_n = 0;
        std::uint64_t prompt_n = 0;
        double prompt_ms = 0.0;
        double prompt_per_token_ms = 0.0;
        double prompt_per_second = 0.0;
        std::uint64_t predicted_n = 0;
        double predicted_ms = 0.0;
        double predicted_per_token_ms = 0.0;
        double predicted_per_second = 0.0;
    };

    enum class UsageState { unavailable };
    using RequestUsage = std::variant<OpenAIUsage, DeepSeekUsage, BonsaiUsage, UsageState>;
}
