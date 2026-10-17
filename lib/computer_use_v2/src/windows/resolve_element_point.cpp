#include "resolve_element_point.h"
#include "automation_client.shared_leaf.h"

#include <OleAuto.h>

#include <cstdint>
#include <string>
#include <utility>
#include <vector>

namespace computer_use_v2::detail::windows
{
    using Microsoft::WRL::ComPtr;

    namespace
    {
        NativeError hresult_error(const char* api, HRESULT result, std::string message,
            std::string type = "system_error")
        {
            return {"resolve_element_point", std::move(type), std::move(message), api, "hresult",
                static_cast<std::uint32_t>(result)};
        }

        NativeResult<std::vector<std::int32_t>> runtime_id(IUIAutomationElement* element)
        {
            SAFEARRAY* array = nullptr;
            const HRESULT result = element->GetRuntimeId(&array);
            if (FAILED(result)) return NativeResult<std::vector<std::int32_t>>::failure(
                hresult_error("IUIAutomationElement::GetRuntimeId", result, "GetRuntimeId failed"));
            if (!array) return NativeResult<std::vector<std::int32_t>>::success({});

            LONG lower = 0;
            LONG upper = -1;
            HRESULT bounds = SafeArrayGetLBound(array, 1, &lower);
            if (SUCCEEDED(bounds)) bounds = SafeArrayGetUBound(array, 1, &upper);
            if (FAILED(bounds))
            {
                SafeArrayDestroy(array);
                return NativeResult<std::vector<std::int32_t>>::failure(
                    hresult_error("SafeArrayGetBound", bounds, "Reading UIA runtime id bounds failed"));
            }

            std::vector<std::int32_t> output;
            output.reserve(static_cast<std::size_t>(upper >= lower ? upper - lower + 1 : 0));
            for (LONG index = lower; index <= upper; ++index)
            {
                int value = 0;
                const HRESULT item = SafeArrayGetElement(array, &index, &value);
                if (FAILED(item))
                {
                    SafeArrayDestroy(array);
                    return NativeResult<std::vector<std::int32_t>>::failure(
                        hresult_error("SafeArrayGetElement", item, "Reading UIA runtime id failed"));
                }
                output.push_back(value);
            }
            SafeArrayDestroy(array);
            return NativeResult<std::vector<std::int32_t>>::success(std::move(output));
        }

        NativeResult<ComPtr<IUIAutomationElement>> resolve_path(IUIAutomationTreeWalker* walker,
            IUIAutomationElement* root, const std::vector<std::uint32_t>& path)
        {
            ComPtr<IUIAutomationElement> current(root);
            for (const auto target_index : path)
            {
                ComPtr<IUIAutomationElement> child;
                HRESULT result = walker->GetFirstChildElement(current.Get(), &child);
                if (FAILED(result)) return NativeResult<ComPtr<IUIAutomationElement>>::failure(
                    hresult_error("IUIAutomationTreeWalker::GetFirstChildElement", result,
                        "Resolving UIA element path failed"));
                if (!child) return NativeResult<ComPtr<IUIAutomationElement>>::failure({
                    "resolve_element_point", "stale_element", "Element path no longer exists",
                    "IUIAutomationTreeWalker", "uia", 0});

                for (std::uint32_t index = 0; index < target_index; ++index)
                {
                    ComPtr<IUIAutomationElement> sibling;
                    result = walker->GetNextSiblingElement(child.Get(), &sibling);
                    if (FAILED(result)) return NativeResult<ComPtr<IUIAutomationElement>>::failure(
                        hresult_error("IUIAutomationTreeWalker::GetNextSiblingElement", result,
                            "Resolving UIA element sibling failed"));
                    if (!sibling) return NativeResult<ComPtr<IUIAutomationElement>>::failure({
                        "resolve_element_point", "stale_element", "Element path no longer exists",
                        "IUIAutomationTreeWalker", "uia", 0});
                    child = std::move(sibling);
                }
                current = std::move(child);
            }
            return NativeResult<ComPtr<IUIAutomationElement>>::success(std::move(current));
        }
    }

    NativeResult<std::pair<std::int32_t, std::int32_t>> resolve_element_point(
        std::uint64_t window_handle, const ElementTarget& target)
    {
        using PointResult = NativeResult<std::pair<std::int32_t, std::int32_t>>;
        if (target.window != 0 && target.window != window_handle)
            return PointResult::failure({"resolve_element_point", "stale_element",
                "Element reference belongs to a different window", "WindowHandle", "uia", 0});

        const HWND window = reinterpret_cast<HWND>(static_cast<std::uintptr_t>(window_handle));
        if (!window || !IsWindow(window))
            return PointResult::failure({"resolve_element_point", "not_found",
                "Window handle is not valid", "IsWindow", "win32", 0});

        DWORD process_id = 0;
        SetLastError(ERROR_SUCCESS);
        if (GetWindowThreadProcessId(window, &process_id) == 0 || process_id == 0)
            return PointResult::failure({"resolve_element_point", "system_error",
                "Reading target window process id failed", "GetWindowThreadProcessId", "win32", GetLastError()});
        if (target.process_id != 0 && target.process_id != process_id)
            return PointResult::failure({"resolve_element_point", "stale_element",
                "Window process changed since the element scan", "GetWindowThreadProcessId", "uia", 0});

        ComApartment apartment;
        if (!apartment.usable())
            return PointResult::failure(hresult_error("CoInitializeEx", apartment.result(), "COM initialization failed"));

        ComPtr<IUIAutomation> automation;
        HRESULT result = CoCreateInstance(CLSID_CUIAutomation, nullptr, CLSCTX_INPROC_SERVER,
            IID_PPV_ARGS(&automation));
        if (FAILED(result)) return PointResult::failure(
            hresult_error("CoCreateInstance(CUIAutomation)", result, "Creating UI Automation client failed"));

        ComPtr<IUIAutomationElement> root;
        result = automation->ElementFromHandle(window, &root);
        if (FAILED(result) || !root) return PointResult::failure(
            hresult_error("IUIAutomation::ElementFromHandle", result, "Binding UI Automation to window failed"));

        ComPtr<IUIAutomationTreeWalker> walker;
        result = automation->get_ControlViewWalker(&walker);
        if (FAILED(result) || !walker) return PointResult::failure(
            hresult_error("IUIAutomation::get_ControlViewWalker", result, "Creating UIA Control View walker failed"));

        auto resolved = resolve_path(walker.Get(), root.Get(), target.path);
        if (!resolved) return PointResult::failure(std::move(*resolved.error));

        const auto current_runtime_id = runtime_id(resolved.value->Get());
        if (!current_runtime_id) return PointResult::failure(std::move(*current_runtime_id.error));
        if (!target.runtime_id.empty() && *current_runtime_id.value != target.runtime_id)
            return PointResult::failure({"resolve_element_point", "stale_element",
                "Element identity changed since the last scan", "GetRuntimeId", "uia", 0});

        POINT point{};
        BOOL clickable = FALSE;
        result = (*resolved.value)->GetClickablePoint(&point, &clickable);
        if (FAILED(result)) return PointResult::failure(
            hresult_error("IUIAutomationElement::GetClickablePoint", result, "Reading clickable point failed"));
        if (!clickable)
            return PointResult::failure({"resolve_element_point", "unsupported_operation",
                "UI Automation did not provide a clickable point for this element",
                "IUIAutomationElement::GetClickablePoint", "uia", 0});

        return PointResult::success({point.x, point.y});
    }
}
