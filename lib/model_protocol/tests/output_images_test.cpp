#include <model_protocol>
#include <fstream>
#include <stdexcept>
#include <iostream>

namespace
{
using nlohmann::json;
void require(bool ok, const char* reason)
{
    if (!ok)
        throw std::runtime_error(reason);
}
} // namespace

int main()
{
    try
    {
        std::ifstream file(HH_IMAGE_RULES_PATH);
        require(static_cast<bool>(file), "Cannot read model_protocol output image DSL");
        const auto registry = json::parse(file);
        const auto& rules = registry.at("rule_sets").at("responses");
        require(!model_protocol::output_images::validate(rules).error, "Real image output rules are invalid");
        const json image{
            {"type", "image_generation_call"}, {"id", "ig_1"}, {"result", "YWJj"}, {"status", "completed"}};
        const auto item = model_protocol::output_images::project(
            rules, json{{"type", "response.output_item.done"}, {"item", image}});
        require(item.value && item.value->size() == 1 && (*item.value)[0].at("id") == "ig_1" &&
                    (*item.value)[0].at("data") == "YWJj",
                "item.done was not projected");
        const auto completed = model_protocol::output_images::project(
            rules, json{{"type", "response.completed"},
                        {"response",
                         {{"output", json::array({image, json{{"type", "message"}},
                                                  json{{"type", "image_generation_call"},
                                                       {"status", "failed"},
                                                       {"result", "WA=="}}})}}}});
        require(completed.value && completed.value->size() == 1,
                "Complete output must extract one image and skip failed/non-image items");
        const auto started = model_protocol::output_images::project_activity(
            rules, json{{"type", "response.output_item.added"},
                        {"item", {{"type", "image_generation_call"}, {"id", "ig_1"}}}});
        require(started.value && started.value->size() == 1 &&
                    (*started.value)[0] == json{{"id", "ig_1"}, {"status", "running"}},
                "Native output item start was not recognized");
        const auto generating = model_protocol::output_images::project_activity(
            rules, json{{"type", "response.image_generation_call.generating"}, {"item_id", "ig_1"}});
        require(generating.value && generating.value->size() == 1 &&
                    generating.value->at(0).at("status") == "generating",
                "Native generating activity was not projected");
        const auto text_added = model_protocol::output_images::project_activity(
            rules,
            json{{"type", "response.output_item.added"}, {"item", {{"type", "message"}, {"id", "msg_2"}}}});
        require(text_added.value && text_added.value->empty(),
                "Non-image output was mistaken for image activity");
        // The interpreter must handle another provider's invented keys with
        // the SAME executable and no source-code changes.
        const json other{
            {"cases", json::array({{{"event", {{"path", json::array({"kind"})}, {"equals", "frame.final"}}},
                                    {"items", {{"path", json::array({"frames"})}, {"array", true}}},
                                    {"item_when", {{"path", json::array({"media"})}, {"equals", "picture"}}},
                                    {"payload", json::array({"blob", "bytes"})},
                                    {"identity", json::array({"uid"})},
                                    {"encoding", "base64"}}})}};
        const auto alternative = model_protocol::output_images::project(
            other, json{{"kind", "frame.final"},
                        {"frames",
                         json::array({json{
                             {"media", "picture"}, {"uid", "custom-9"}, {"blob", {{"bytes", "WQ=="}}}}})}});
        require(alternative.value && alternative.value->size() == 1 &&
                    (*alternative.value)[0].at("id") == "custom-9" &&
                    (*alternative.value)[0].at("data") == "WQ==",
                "Provider-independent selectors failed");
        auto other_activity = other;
        other_activity["activity_cases"] =
            json::array({{{"event", {{"path", json::array({"kind"})}, {"equals", "picture.begin"}}},
                          {"identity", json::array({"asset", "uid"})},
                          {"status", "running"}}});
        const auto custom_start = model_protocol::output_images::project_activity(
            other_activity, json{{"kind", "picture.begin"}, {"asset", {{"uid", "custom-9"}}}});
        require(custom_start.value && custom_start.value->size() == 1 &&
                    custom_start.value->at(0).at("id") == "custom-9",
                "Alternative native provider image start selectors failed");
        const auto broken = model_protocol::output_images::project(
            other, json{{"kind", "frame.final"}, {"frames", "not an array"}});
        require(broken.error && broken.error->type == "protocol_error",
                "Invalid matching payload was silently dropped");
        auto invalid = other;
        invalid["cases"][0]["items"]["path"] = json::array();
        require(model_protocol::output_images::validate(invalid).error.has_value(),
                "Malformed DSL was silently accepted");
        std::cout << "model_protocol image output DSL tests passed\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
