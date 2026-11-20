#include "tool_runtime.execution_dispatch.support_public.h"
#include "runtime/parse_tool_call.h"
#include "runtime/dispatch_typescript.h"
#include "runtime/dispatch_native.h"
#include "runtime/is_typescript_tool.h"
#include "runtime/read_state.h"
#include "platform/current_workspace.h"
#include "platform/path_text.shared_leaf.h"
#include "error/error.shared_leaf.h"

namespace tool_runtime::detail
{
Result<process_plan> dispatch_tool(const nlohmann::json& input, const runtime_requirements& requirements)
{
    try
    {
        auto parsed = parse_tool_call(input);
        if (parsed.error)
            return Result<process_plan>::failure(std::move(*parsed.error));
        auto workspace = current_workspace();
        if (workspace.error)
            return Result<process_plan>::failure(std::move(*workspace.error));
        const ToolCall& call = *parsed.value;
        if (const auto native = requirements.native_tools.find(call.name);
            native != requirements.native_tools.end())
            return dispatch_native(call.id, call.name, call.arguments, *workspace.value, native->second);
        if (!is_typescript_tool(call.name))
            return Result<process_plan>::failure(make_error("dispatch_tool", "configuration_error",
                                                            "Tool is not registered", {{"tool", call.name}}));
        return dispatch_typescript(call.name, call.normalized, *workspace.value, requirements,
                                   read_files(path_text(*workspace.value)));
    }
    catch (...)
    {
        return Result<process_plan>::failure(current_exception_error("dispatch_tool"));
    }
}

} // namespace tool_runtime::detail
