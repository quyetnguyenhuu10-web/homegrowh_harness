#include <computer_use_v2>
#include "session_state.h"
#include "windows/scan_elements.h"

#include <string>
#include <utility>

namespace computer_use_v2
{
    namespace
    {
        Error public_error(std::string_view operation, const detail::windows::NativeError& native)
        {
            nlohmann::json::array_t data;
            data.push_back({
                {"api", native.api}, {"category", native.category},
                {"code", native.code}, {"native_operation", native.operation},
            });
            return {"computer_use_v2", std::string(operation), native.type, native.message,
                std::move(data), {}};
        }
    }

    Result<Inspection> list_elements(WindowHandle window, std::uint32_t max_depth,
        std::uint32_t max_elements)
    {
        auto permitted = detail::require_active_session("list_elements");
        if (!permitted) return Result<Inspection>::failure(std::move(*permitted.error));
        auto native = detail::windows::scan_window_elements(window, max_depth, max_elements);
        if (!native) return Result<Inspection>::failure(public_error("list_elements", *native.error));

        Inspection output;
        output.truncated = native.value->truncated;
        output.elements.reserve(native.value->elements.size());
        for (auto& item : native.value->elements)
        {
            Element element;
            element.index = item.index;
            element.depth = item.depth;
            element.reference.window = item.reference.window;
            element.reference.process_id = item.reference.process_id;
            element.reference.path = std::move(item.reference.path);
            element.reference.runtime_id = std::move(item.reference.runtime_id);
            element.reference.automation_id = std::move(item.reference.automation_id);
            element.reference.name = std::move(item.reference.name);
            element.reference.class_name = std::move(item.reference.class_name);
            element.reference.control_type = item.reference.control_type;
            element.localized_control_type = std::move(item.localized_control_type);
            element.enabled = item.enabled;
            element.offscreen = item.offscreen;
            output.elements.push_back(std::move(element));
        }
        return Result<Inspection>::success(std::move(output));
    }

}
