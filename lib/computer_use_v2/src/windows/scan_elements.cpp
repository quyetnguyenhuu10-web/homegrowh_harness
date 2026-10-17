#include "scan_elements.h"
#include "automation_client.shared_leaf.h"

#include <OleAuto.h>

#include <cstdint>
#include <deque>
#include <string>
#include <utility>
#include <vector>

namespace computer_use_v2::detail::windows
{
    using Microsoft::WRL::ComPtr;

    namespace
    {
        NativeError hresult_error(const char* api, HRESULT result, std::string message)
        {
            return {"scan_window_elements", "system_error", std::move(message), api, "hresult",
                static_cast<std::uint32_t>(result)};
        }

        std::string utf8(BSTR value)
        {
            if (!value) return {};
            const auto length = static_cast<int>(SysStringLen(value));
            if (length == 0) return {};
            const int count = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value, length,
                nullptr, 0, nullptr, nullptr);
            if (count <= 0) return {};
            std::string output(static_cast<std::size_t>(count), '\0');
            if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value, length,
                    output.data(), count, nullptr, nullptr) <= 0)
                return {};
            return output;
        }

        NativeResult<std::vector<std::int32_t>> runtime_id(IUIAutomationElement* element)
        {
            SAFEARRAY* array = nullptr;
            const HRESULT result = element->GetRuntimeId(&array);
            if (FAILED(result))
                return NativeResult<std::vector<std::int32_t>>::failure(
                    hresult_error("IUIAutomationElement::GetRuntimeId", result, "GetRuntimeId failed"));
            if (!array) return NativeResult<std::vector<std::int32_t>>::success({});

            LONG lower = 0;
            LONG upper = -1;
            HRESULT bound_result = SafeArrayGetLBound(array, 1, &lower);
            if (SUCCEEDED(bound_result)) bound_result = SafeArrayGetUBound(array, 1, &upper);
            if (FAILED(bound_result))
            {
                SafeArrayDestroy(array);
                return NativeResult<std::vector<std::int32_t>>::failure(
                    hresult_error("SafeArrayGetBound", bound_result, "Reading UIA runtime id bounds failed"));
            }

            std::vector<std::int32_t> output;
            output.reserve(static_cast<std::size_t>(upper >= lower ? upper - lower + 1 : 0));
            for (LONG index = lower; index <= upper; ++index)
            {
                int value = 0;
                const HRESULT item_result = SafeArrayGetElement(array, &index, &value);
                if (FAILED(item_result))
                {
                    SafeArrayDestroy(array);
                    return NativeResult<std::vector<std::int32_t>>::failure(
                        hresult_error("SafeArrayGetElement", item_result, "Reading UIA runtime id failed"));
                }
                output.push_back(value);
            }
            SafeArrayDestroy(array);
            return NativeResult<std::vector<std::int32_t>>::success(std::move(output));
        }

        NativeResult<NativeElement> describe_element(IUIAutomationElement* element,
            std::uint64_t window, std::uint32_t process_id, std::uint32_t index,
            std::uint32_t depth, std::vector<std::uint32_t> path)
        {
            NativeElement output;
            output.index = index;
            output.depth = depth;
            output.reference.window = window;
            output.reference.process_id = process_id;
            output.reference.path = std::move(path);

            const auto id = runtime_id(element);
            if (!id) return NativeResult<NativeElement>::failure(std::move(*id.error));
            output.reference.runtime_id = std::move(*id.value);

            BSTR value = nullptr;
            HRESULT result = element->get_CurrentAutomationId(&value);
            if (FAILED(result)) return NativeResult<NativeElement>::failure(
                hresult_error("get_CurrentAutomationId", result, "Reading AutomationId failed"));
            output.reference.automation_id = utf8(value);
            SysFreeString(value);

            value = nullptr;
            result = element->get_CurrentName(&value);
            if (FAILED(result)) return NativeResult<NativeElement>::failure(
                hresult_error("get_CurrentName", result, "Reading element name failed"));
            output.reference.name = utf8(value);
            SysFreeString(value);

            value = nullptr;
            result = element->get_CurrentClassName(&value);
            if (FAILED(result)) return NativeResult<NativeElement>::failure(
                hresult_error("get_CurrentClassName", result, "Reading class name failed"));
            output.reference.class_name = utf8(value);
            SysFreeString(value);

            CONTROLTYPEID control_type = 0;
            result = element->get_CurrentControlType(&control_type);
            if (FAILED(result)) return NativeResult<NativeElement>::failure(
                hresult_error("get_CurrentControlType", result, "Reading control type failed"));
            output.reference.control_type = control_type;

            value = nullptr;
            result = element->get_CurrentLocalizedControlType(&value);
            if (FAILED(result)) return NativeResult<NativeElement>::failure(
                hresult_error("get_CurrentLocalizedControlType", result, "Reading localized control type failed"));
            output.localized_control_type = utf8(value);
            SysFreeString(value);

            BOOL enabled = FALSE;
            result = element->get_CurrentIsEnabled(&enabled);
            if (FAILED(result)) return NativeResult<NativeElement>::failure(
                hresult_error("get_CurrentIsEnabled", result, "Reading enabled state failed"));
            output.enabled = enabled != FALSE;

            BOOL offscreen = FALSE;
            result = element->get_CurrentIsOffscreen(&offscreen);
            if (FAILED(result)) return NativeResult<NativeElement>::failure(
                hresult_error("get_CurrentIsOffscreen", result, "Reading offscreen state failed"));
            output.offscreen = offscreen != FALSE;

            return NativeResult<NativeElement>::success(std::move(output));
        }
    }

    NativeResult<NativeInspection> scan_window_elements(std::uint64_t window_handle,
        std::uint32_t max_depth, std::uint32_t max_elements)
    {
        if (max_elements == 0)
            return NativeResult<NativeInspection>::failure({"scan_window_elements", "validation_error",
                "max_elements must be greater than zero", "scan_window_elements", "validation", 0});

        const HWND window = reinterpret_cast<HWND>(static_cast<std::uintptr_t>(window_handle));
        if (!window || !IsWindow(window))
            return NativeResult<NativeInspection>::failure({"scan_window_elements", "not_found",
                "Window handle is not valid", "IsWindow", "win32", 0});

        DWORD process_id = 0;
        SetLastError(ERROR_SUCCESS);
        if (GetWindowThreadProcessId(window, &process_id) == 0 || process_id == 0)
            return NativeResult<NativeInspection>::failure({"scan_window_elements", "system_error",
                "Reading target window process id failed", "GetWindowThreadProcessId", "win32",
                GetLastError()});

        ComApartment apartment;
        if (!apartment.usable())
            return NativeResult<NativeInspection>::failure(
                hresult_error("CoInitializeEx", apartment.result(), "COM initialization failed"));

        ComPtr<IUIAutomation> automation;
        HRESULT result = CoCreateInstance(CLSID_CUIAutomation, nullptr, CLSCTX_INPROC_SERVER,
            IID_PPV_ARGS(&automation));
        if (FAILED(result)) return NativeResult<NativeInspection>::failure(
            hresult_error("CoCreateInstance(CUIAutomation)", result, "Creating UI Automation client failed"));

        ComPtr<IUIAutomationElement> root;
        result = automation->ElementFromHandle(window, &root);
        if (FAILED(result) || !root) return NativeResult<NativeInspection>::failure(
            hresult_error("IUIAutomation::ElementFromHandle", result, "Binding UI Automation to window failed"));

        ComPtr<IUIAutomationTreeWalker> walker;
        result = automation->get_ControlViewWalker(&walker);
        if (FAILED(result) || !walker) return NativeResult<NativeInspection>::failure(
            hresult_error("IUIAutomation::get_ControlViewWalker", result, "Creating UIA Control View walker failed"));

        struct Pending
        {
            ComPtr<IUIAutomationElement> element;
            std::uint32_t depth = 0;
            std::vector<std::uint32_t> path;
        };

        NativeInspection inspection;
        std::deque<Pending> queue;
        queue.push_back({root, 0, {}});

        while (!queue.empty())
        {
            Pending current = std::move(queue.front());
            queue.pop_front();
            if (inspection.elements.size() >= max_elements)
            {
                inspection.truncated = true;
                break;
            }

            auto described = describe_element(current.element.Get(), window_handle, process_id,
                static_cast<std::uint32_t>(inspection.elements.size()), current.depth, current.path);
            if (!described) return NativeResult<NativeInspection>::failure(std::move(*described.error));
            inspection.elements.push_back(std::move(*described.value));

            if (current.depth >= max_depth) continue;

            ComPtr<IUIAutomationElement> child;
            result = walker->GetFirstChildElement(current.element.Get(), &child);
            if (FAILED(result)) return NativeResult<NativeInspection>::failure(
                hresult_error("IUIAutomationTreeWalker::GetFirstChildElement", result,
                    "Walking first UIA child failed"));

            std::uint32_t child_index = 0;
            while (child)
            {
                auto child_path = current.path;
                child_path.push_back(child_index++);
                queue.push_back({child, current.depth + 1, std::move(child_path)});

                ComPtr<IUIAutomationElement> sibling;
                result = walker->GetNextSiblingElement(child.Get(), &sibling);
                if (FAILED(result)) return NativeResult<NativeInspection>::failure(
                    hresult_error("IUIAutomationTreeWalker::GetNextSiblingElement", result,
                        "Walking UIA sibling failed"));
                child = std::move(sibling);
            }
        }

        if (!queue.empty()) inspection.truncated = true;
        return NativeResult<NativeInspection>::success(std::move(inspection));
    }
}
