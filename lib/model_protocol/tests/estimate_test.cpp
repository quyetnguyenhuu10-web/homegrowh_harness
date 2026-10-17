#include <model_protocol>
#include <nlohmann/json.hpp>

#include <cstdint>
#include <iostream>
#include <stdexcept>
#include <string>

namespace
{
    using nlohmann::json;

    void check(bool condition, const char* message)
    {
        if (!condition) throw std::runtime_error(message);
    }

    std::uint64_t serialized(const json& value)
    {
        std::uint64_t characters = 0;
        for (unsigned char ch : value.dump())
            if ((ch & 0xC0u) != 0x80u) ++characters;
        return characters / 4;
    }

    template<typename Function>
    void rejects(Function&& function)
    {
        try { function(); }
        catch (const std::invalid_argument&) { return; }
        throw std::runtime_error("invalid estimate input accepted");
    }
}

int main()
{
    try
    {
        const json messages = json::array({
            {{"role", "user"}, {"content", "hello"}},
            {{"role", "assistant"}, {"content", "world"}}
        });
        const json tools = json::array({
            {{"type", "function"}, {"function", {{"name", "read"}}}}
        });
        const json visible = {{"messages", messages}, {"tools", tools}};
        const json request = {
            {"messages", messages}, {"tools", tools},
            {"model", "not-visible"}, {"stream", true}
        };
        check(model_protocol::context_usage::estimate(messages) == serialized(messages),
            "message estimate differs");
        check(model_protocol::context_usage::estimate(request) == serialized(visible),
            "request metadata leaked into estimate");
        check(model_protocol::context_usage::estimate(json::object()) == 0,
            "empty object estimate differs");
        check(model_protocol::context_usage::estimate(json::array()) == 0,
            "empty array estimate differs");
        check(model_protocol::context_usage::estimate(json::array({"áéíó漢🙂"})) == 2,
            "UTF-8 estimate differs");
        check(model_protocol::context_usage::estimate(json::array({"\n"})) == 1,
            "JSON escaping estimate differs");

        // Image payloads are transport bytes, not model-visible text tokens.
        // The same structure occurs in user messages and ordinary tool
        // results; neither endpoint nor tool name is part of this estimate.
        const std::string image_url = "data:image/png;base64," + std::string(91320, 'A');
        const json image_parts = json::array({
            {{"type", "input_text"}, {"text", "Image details"}},
            {{"type", "input_image"}, {"image_url", image_url}}
        });
        const json tool_image = json::array({
            {{"role", "tool"}, {"tool_call_id", "call_1"}, {"content", image_parts}}
        });
        const json expected_text = json::array({
            {{"role", "tool"}, {"tool_call_id", "call_1"}, {"content", json::array({
                {{"type", "input_text"}, {"text", "Image details"}},
                {{"type", "input_image"}, {"image_url", "data:image/png;base64,"}}
            })}}
        });
        check(model_protocol::context_usage::estimate(tool_image)
                == serialized(expected_text) + 1844,
            "Image Base64 must be replaced by an image budget");
        check(model_protocol::context_usage::estimate(json::array({
                {{"role", "user"}, {"content", image_parts}}
            })) == serialized(json::array({
                {{"role", "user"}, {"content", json::array({
                    {{"type", "input_text"}, {"text", "Image details"}},
                    {{"type", "input_image"}, {"image_url", "data:image/png;base64,"}}
                })}}
            })) + 1844,
            "User and tool images must use the same accounting");

        const json paired = json::array({tool_image.front(), tool_image.front()});
        const json paired_short = json::array({expected_text.front(), expected_text.front()});
        check(model_protocol::context_usage::estimate(paired)
                == serialized(paired_short) + 2 * 1844,
            "Multiple images must contribute independently");
        const json image_asset = json::array({
            {{"kind", "image_asset"}, {"mime_type", "image/png"},
             {"data_base64", std::string(91320, 'A')}}
        });
        const json empty_asset = json::array({
            {{"kind", "image_asset"}, {"mime_type", "image/png"}, {"data_base64", ""}}
        });
        check(model_protocol::context_usage::estimate(image_asset)
                == serialized(empty_asset) + 1844,
            "Structured legacy image assets must exclude Base64");
        const json unrelated = json::array({
            {{"role", "tool"}, {"content", std::string(91320, 'A')}},
            {{"role", "user"}, {"content", image_url}},
            {{"type", "unknown"}, {"image_url", image_url}}
        });
        check(model_protocol::context_usage::estimate(unrelated) == serialized(unrelated),
            "Unmarked Base64 and arbitrary image-looking text remain textual");
        const json remote = json::array({
            {{"type", "input_image"}, {"image_url", "https://example.com/image.png"}}
        });
        check(model_protocol::context_usage::estimate(remote) == serialized(remote) + 1844,
            "Remote image references must contribute an image budget");

        rejects([] { model_protocol::context_usage::estimate(json(nullptr)); });
        rejects([] { model_protocol::context_usage::estimate(json{{"messages", 1}}); });
        rejects([] { model_protocol::context_usage::estimate(json{{"tools", "invalid"}}); });
        std::cout << "model_protocol estimate PASS\n";
        return 0;
    }
    catch (const std::exception& ex)
    {
        std::cerr << ex.what() << '\n';
        return 1;
    }
}
