#include <model_protocol>

#include <chrono>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <limits>
#include <stdexcept>
#include <string_view>

namespace
{
    using json = nlohmann::json;
    using namespace model_protocol;

    void expect(bool valid, std::string_view message)
    {
        if (!valid) throw std::runtime_error(std::string(message));
    }

    json checked(Result<json> result)
    {
        if (result.error)
            throw std::runtime_error(result.error->operation + ": " + result.error->message
                + " " + json(result.error->data).dump());
        expect(result.value.has_value(), "Success must contain a value");
        return std::move(*result.value);
    }

    json from(std::string_view vendor, std::string_view endpoint, const json& response)
    {
        return checked(context_usage::evaluate_file(
            std::filesystem::path(HH_USAGE_JSON_DIR) / (std::string(vendor) + ".json"),
            endpoint, response));
    }

    void errors(Result<json> result, std::string_view operation)
    {
        expect(result.error.has_value(), "Invalid usage must return an error");
        expect(result.error->source == "model_protocol", "Wrong HHError source");
        expect(result.error->operation == operation, "Wrong HHError operation");
        expect(!result.error->type.empty() && !result.error->message.empty(),
            "Error must keep type and message");
        expect(result.error->data.size() == 1, "Error schema must keep data array");
        expect(result.error->causes.empty(), "Error schema must keep causes array");
    }

    json configuration()
    {
        return {
            {"dynamic", {
                {"usage_path", {"usage"}},
                {"fields", {
                    {"prompt", json::array({json::array({"in"})})},
                    {"completion", json::array({json::array({"out"})})}
                }},
                {"calculations", {
                    {"context", {{"add", {{{"ref", "prompt"}}, {{"ref", "completion"}}}}}}
                }}
            }}
        };
    }

    void check_provider_fixtures()
    {
        const json openai_chat = {
            {"usage", {
                {"prompt_tokens", 100},
                {"prompt_tokens_details", {{"cached_tokens", 80}, {"audio_tokens", 11}}},
                {"completion_tokens", 20},
                {"completion_tokens_details", {{"reasoning_tokens", 8}}},
                {"total_tokens", 120}
            }}
        };
        const auto chat = from("openai", "chat_completions", openai_chat);
        expect(chat.at("context") == 120, "OpenAI: cache counted twice");
        expect(chat.at("prompt_cache") == 80 && chat.at("reasoning") == 8,
            "OpenAI: missing detailed usage");
        expect(chat.at("total") == 120, "OpenAI: total must be preserved");

        const json responses = {
            {"usage", {
                {"input_tokens", 120},
                {"input_tokens_details", {{"cached_tokens", 45}, {"cache_write_tokens", 5}}},
                {"output_tokens", 30},
                {"output_tokens_details", {{"reasoning_tokens", 10}}},
                {"total_tokens", 150}
            }}
        };
        const auto res = from("openai", "responses", responses);
        expect(res.at("context") == 150 && res.at("prompt_cache_write") == 5,
            "OpenAI Responses: wrong field paths or formula");

        const json deepseek = {
            {"usage", {
                {"prompt_tokens", 100},
                {"prompt_cache_hit_tokens", 60},
                {"prompt_cache_miss_tokens", 40},
                {"completion_tokens", 50},
                {"total_tokens", 150},
                {"completion_tokens_details", {{"reasoning_tokens", 20}}}
            }}
        };
        const auto seek = from("deepseek", "chat_completions", deepseek);
        expect(seek.at("context") == 150, "DeepSeek cache hit/miss count incorrect");
        expect(seek.at("prompt_cache_miss") == 40 && seek.at("reasoning") == 20,
            "DeepSeek detail fields incorrect");

        // If cache breakdown is unavailable the JSON coalesce rule selects
        // the documented prompt+completion path without any new C++ branch.
        const auto fallback = from("deepseek", "chat_completions", {
            {"usage", {{"prompt_tokens", 100}, {"completion_tokens", 50}}}
        });
        expect(fallback.at("context") == 150, "DeepSeek declarative fallback failed");
        expect(!fallback.contains("prompt_cache_miss"), "Missing fields must not become zero");

        // If prompt total is unavailable but cache components exist, the
        // first expression is sufficient on its own.
        const auto cache_only = from("deepseek", "chat_completions", {
            {"usage", {
                {"prompt_cache_hit_tokens", 60}, {"prompt_cache_miss_tokens", 40},
                {"completion_tokens", 50}
            }}
        });
        expect(cache_only.at("context") == 150, "DeepSeek cache-only formula failed");

        const json nano = {
            {"usage", {
                {"prompt_tokens", 90}, {"cache_read_input_tokens", 30},
                {"cache_creation_input_tokens", 10}, {"completion_tokens", 20},
                {"reasoning_tokens", 5}, {"total_tokens", 110}
            }}
        };
        const auto nano_chat = from("nanoGPT", "chat_completions", nano);
        expect(nano_chat.at("context") == 110 && nano_chat.at("prompt_cache") == 30,
            "NanoGPT Chat: mapping incorrect");
        expect(nano_chat.at("reasoning") == 5 && nano_chat.at("prompt_cache_write") == 10,
            "NanoGPT Chat: reasoning/write field incorrect");

        const auto nano_responses = from("nanoGPT", "responses", {
            {"usage", {
                {"input_tokens", 70}, {"output_tokens", 9}, {"total_tokens", 79},
                {"input_tokens_details", {{"cached_tokens", 12}}}
            }}
        });
        expect(nano_responses.at("context") == 79, "NanoGPT Responses formula incorrect");
        expect(nano_responses.at("prompt_cache") == 12, "NanoGPT Responses cache incorrect");

        // All three provider config files implement the Responses endpoint.
        expect(from("deepseek", "responses", responses).at("context") == 150,
            "DeepSeek Responses should use the same generic interpreter");
    }

    void check_validation_and_arithmetic()
    {
        const json response = {{"usage", {{"in", 100}, {"out", 20}}}};
        const auto base = configuration();
        expect(checked(context_usage::evaluate(base, "dynamic", response)).at("context") == 120,
            "Basic add must work");
        expect(checked(context_usage::evaluate(base, "dynamic", {
            {"usage", {{"in", 0}, {"out", 0}}}})).at("context") == 0,
            "Zero is different from missing");

        auto config = base;
        config["dynamic"]["calculations"]["context"] = {
            {"subtract", {{{"ref", "prompt"}}, {{"const", 3}}}}
        };
        expect(checked(context_usage::evaluate(config, "dynamic", response)).at("context") == 97,
            "Changing JSON arithmetic must change output with same C++ implementation");
        config["dynamic"]["calculations"]["context"] = {
            {"coalesce", {{{"ref", "does_not_exist"}}, {{"const", 1}}}}
        };
        errors(context_usage::evaluate(config, "dynamic", response), "evaluate_formula");

        config = base;
        config["dynamic"]["fields"]["prompt"] = json::array({
            json::array({"fallback"}), json::array({"in"})
        });
        expect(checked(context_usage::evaluate(config, "dynamic", response)).at("context") == 120,
            "First-present selector must select the second path");
        config["dynamic"]["fields"]["prompt"] = json::array({json::array({"missing"})});
        errors(context_usage::evaluate(config, "dynamic", response), "evaluate_usage");

        config = base;
        config["dynamic"]["fields"]["prompt"] = json::array({
            json::array({"in"}), json::array({"fallback"})
        });
        errors(context_usage::evaluate(config, "dynamic", {
            {"usage", {{"in", "not-a-number"}, {"fallback", 5}, {"out", 2}}}
        }), "evaluate_usage");

        config = base;
        config["dynamic"]["calculations"]["context"] = {
            {"subtract", {{{"ref", "completion"}}, {{"ref", "prompt"}}}}
        };
        errors(context_usage::evaluate(config, "dynamic", response), "evaluate_formula");
        config = base;
        errors(context_usage::evaluate(config, "dynamic", {
            {"usage", {{"in", std::numeric_limits<std::uint64_t>::max()}, {"out", 1}}}
        }), "evaluate_formula");
        config["dynamic"]["calculations"]["context"] = {{"multiply", json::array({1, 2})}};
        errors(context_usage::evaluate(config, "dynamic", response), "evaluate_formula");
        errors(context_usage::evaluate(base, "missing-endpoint", response), "evaluate_usage");
        errors(context_usage::evaluate(base, "dynamic", json::object()), "evaluate_usage");
    }

    struct TemporaryFile
    {
        std::filesystem::path path;
        ~TemporaryFile()
        {
            std::error_code ignored;
            std::filesystem::remove(path, ignored);
        }
    };

    void check_file_change_without_recompile()
    {
        TemporaryFile file{
            std::filesystem::temp_directory_path() /
                ("hh-usage-formula-" +
                 std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()) +
                 ".json")
        };
        auto config = configuration();
        const json response = {{"usage", {{"in", 10}, {"out", 5}}}};
        auto save = [&]
        {
            std::ofstream output(file.path, std::ios::binary | std::ios::trunc);
            expect(output.good(), "Could not create test rule");
            output << config.dump();
            expect(output.good(), "Could not write test rule");
        };
        save();
        expect(checked(context_usage::evaluate_file(file.path, "dynamic", response))
            .at("context") == 15, "First rule document failed");

        // Only edit the JSON file; the very same compiled function runs again.
        config["dynamic"]["usage_path"] = {"counts"};
        config["dynamic"]["fields"]["prompt"] = json::array({json::array({"input"})});
        config["dynamic"]["fields"]["completion"] = json::array({json::array({"output"})});
        config["dynamic"]["calculations"]["context"] = {
            {"subtract", {
                {{"add", {{{"ref", "prompt"}}, {{"ref", "completion"}}}}},
                {{"const", 2}}
            }}
        };
        save();
        expect(checked(context_usage::evaluate_file(file.path, "dynamic", {
            {"counts", {{"input", 10}, {"output", 5}}}
        })).at("context") == 13, "Changed JSON must change selectors and formula");
        errors(context_usage::evaluate_file(file.path, "dynamic", response), "evaluate_usage");
    }
}

int main()
{
    try
    {
        check_provider_fixtures();
        check_validation_and_arithmetic();
        check_file_change_without_recompile();
        std::cout << "PASS: usage paths, formulas, provider configs and JSON-only changes\n";
        return 0;
    }
    catch (const std::exception& ex)
    {
        std::cerr << "FAIL: " << ex.what() << '\n';
        return 1;
    }
}
