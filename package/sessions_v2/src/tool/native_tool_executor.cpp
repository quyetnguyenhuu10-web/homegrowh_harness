#include "native_tool_executor.h"

namespace sessions_v2::detail
{
// Hardcoded, exact tool IDs. Neither tool descriptions nor model
// arguments can opt arbitrary tools out of filesystem PSEC.
bool NativeToolExecutor::computer_use_tool(const nlohmann::json& call)
{
    if (!call.is_object() || !call.contains("function") || !call.at("function").is_object() ||
        !call.at("function").contains("name") || !call.at("function").at("name").is_string())
        return false;
    const auto& name = call.at("function").at("name").get_ref<const std::string&>();
    static constexpr std::string_view allowed[] = {
        "ComputerMovePoint",        "ComputerLeftClickPoint",    "ComputerRightClickPoint",
        "ComputerDoubleClickPoint", "ComputerScrollPoint",       "ComputerTypeTextPoint",
        "ComputerPressKeyPoint",    "ComputerDragPoint",         "ComputerMoveElement",
        "ComputerLeftClickElement", "ComputerRightClickElement", "ComputerDoubleClickElement",
        "ComputerScrollElement",    "ComputerTypeTextElement",   "ComputerPressKeyElement",
        "ComputerDragElement",      "ComputerListElements",      "ComputerScreenshotWindow",
        "ComputerGetWindow",        "ComputerScanWindows",       "ComputerRegisterSession",
        "ComputerCancelSession",
    };
    for (const auto allowed_name : allowed)
        if (name == allowed_name)
            return true;
    return false;
}
} // namespace sessions_v2::detail
