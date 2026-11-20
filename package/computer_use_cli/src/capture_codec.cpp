#include "capture_codec.h"

namespace computer_use_cli::codec
{
using json = nlohmann::json;
using namespace computer_use_v2;
json reference_json(const ElementRef& value)
{
    return {{"window", std::to_string(value.window)},
            {"process_id", value.process_id},
            {"path", value.path},
            {"runtime_id", value.runtime_id},
            {"automation_id", value.automation_id},
            {"name", value.name},
            {"class_name", value.class_name},
            {"control_type", value.control_type}};
}

json window_json(const Window& value)
{
    return {{"window", std::to_string(value.handle)},
            {"process_id", value.process_id},
            {"title", value.title},
            {"class_name", value.class_name},
            {"visible", value.visible},
            {"foreground", value.foreground}};
}

std::string base64_png(const std::vector<std::uint8_t>& bytes)
{
    static constexpr char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string result;
    result.reserve(4 * ((bytes.size() + 2) / 3));
    for (std::size_t index = 0; index < bytes.size(); index += 3)
    {
        const auto first = bytes[index];
        const auto second = index + 1 < bytes.size() ? bytes[index + 1] : 0;
        const auto third = index + 2 < bytes.size() ? bytes[index + 2] : 0;
        result.push_back(alphabet[first >> 2]);
        result.push_back(alphabet[((first & 3U) << 4) | (second >> 4)]);
        result.push_back(index + 1 < bytes.size() ? alphabet[((second & 15U) << 2) | (third >> 6)] : '=');
        result.push_back(index + 2 < bytes.size() ? alphabet[third & 63U] : '=');
    }
    return result;
}
} // namespace computer_use_cli::codec
