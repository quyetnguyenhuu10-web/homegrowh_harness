#include "tool_runtime.load_rule.support_public.h"
#include "error/error.shared_leaf.h"
#include "platform/path_text.shared_leaf.h"
#include "platform/read_json_file.h"

namespace tool_runtime::detail
{
using json = nlohmann::json;
Result<json> load_tool_rule(const std::filesystem::path& path)
{
    std::error_code code;
    const bool regular = std::filesystem::is_regular_file(path, code);
    if (code)
        return Result<json>::failure(make_system_error("load_tool_rule", "std::filesystem::is_regular_file",
                                                       code, {{"path", path_text(path)}}));
    if (!regular)
        return Result<json>::failure(make_error("load_tool_rule", "validation_error",
                                                "Tool rule path must be a regular JSON file",
                                                {{"path", path_text(path)}}));
    auto parsed = read_json_file(path, "load_tool_rule");
    if (parsed.error)
        return parsed;
    if (!parsed.value->is_object())
        return Result<json>::failure(make_error("extract_tool_call", "validation_error",
                                                "Tool rule document must be an object",
                                                {{"path", "tool_rule"}, {"value", *parsed.value}}));
    return parsed;
}
} // namespace tool_runtime::detail
