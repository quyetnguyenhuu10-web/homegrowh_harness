#include "uia_internal.h"
#include "utf.h"

#include <OleAuto.h>
#include <cstdint>
#include <deque>
#include <limits>
#include <string>
#include <utility>

namespace computer_use::detail::windows
{
    namespace
    {
        struct Bstr final
        {
            BSTR value = nullptr;
            ~Bstr() { SysFreeString(value); }
            Bstr(const Bstr&) = delete;
            Bstr& operator=(const Bstr&) = delete;
            Bstr() = default;
            std::string text(std::string_view operation) const
            {
                return value ? utf8({value, SysStringLen(value)}, operation) : "";
            }
        };

        ComPtr<IUIAutomationCondition> make_property(IUIAutomation* automation,
            PROPERTYID id, const std::string& value, std::string_view operation)
        {
            const std::wstring string = wide(value, operation);
            if (string.size() > std::numeric_limits<UINT>::max())
                throw ErrorException(error(operation, "validation_error", "Selector exceeds BSTR size limit"));
            BSTR raw = SysAllocStringLen(string.data(), static_cast<UINT>(string.size()));
            if (!raw)
                throw ErrorException(os_error(operation, "SysAllocStringLen", ERROR_OUTOFMEMORY, "win32"));
            VARIANT prop{};
            prop.vt = VT_BSTR;
            prop.bstrVal = raw;
            ComPtr<IUIAutomationCondition> condition;
            const HRESULT hr = automation->CreatePropertyCondition(id, prop, condition.GetAddressOf());
            VariantClear(&prop);
            check(hr, operation, "IUIAutomation::CreatePropertyCondition");
            return condition;
        }

        ComPtr<IUIAutomationCondition> make_property(IUIAutomation* automation,
            PROPERTYID id, LONG value, std::string_view operation)
        {
            VARIANT prop{};
            prop.vt = VT_I4;
            prop.lVal = value;
            ComPtr<IUIAutomationCondition> condition;
            check(automation->CreatePropertyCondition(id, prop, condition.GetAddressOf()),
                operation, "IUIAutomation::CreatePropertyCondition");
            return condition;
        }
    }

    void check(HRESULT hr, std::string_view operation, const char* api)
    {
        if (FAILED(hr))
            throw ErrorException(os_error(operation, api, static_cast<std::uint32_t>(hr), "hresult"));
    }

    Context::Context(std::string_view name) : operation(name)
    {
        const HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        check(hr, operation, "CoInitializeEx");
        initialized_ = true;
        // CoCreateInstance failure must still call CoUninitialize.
        try
        {
            check(CoCreateInstance(CLSID_CUIAutomation, nullptr, CLSCTX_INPROC_SERVER,
                IID_PPV_ARGS(automation.GetAddressOf())), operation, "CoCreateInstance(CUIAutomation)");
        }
        catch (...)
        {
            CoUninitialize();
            initialized_ = false;
            throw;
        }
    }

    Context::~Context() noexcept
    {
        automation.Reset();
        if (initialized_) CoUninitialize();
    }

    ComPtr<IUIAutomationElement> Context::root(WindowHandle handle) const
    {
        const HWND hwnd = reinterpret_cast<HWND>(static_cast<std::uintptr_t>(handle));
        if (handle == 0 || !IsWindow(hwnd))
            throw ErrorException(error(operation, "not_found", "Target HWND does not identify a live window",
                {{"window", handle}}));
        ComPtr<IUIAutomationElement> element;
        check(automation->ElementFromHandle(hwnd, element.GetAddressOf()), operation,
            "IUIAutomation::ElementFromHandle");
        if (!element)
            throw ErrorException(error(operation, "not_found", "UI Automation root element is unavailable",
                {{"window", handle}}));
        return element;
    }

    ComPtr<IUIAutomationCondition> Context::condition(const Selector& selector) const
    {
        if (!selector.automation_id && !selector.name && !selector.class_name && !selector.control_type)
            throw ErrorException(error(operation, "validation_error", "Selector must contain at least one property"));
        ComPtr<IUIAutomationCondition> result;
        const auto append = [&](ComPtr<IUIAutomationCondition> next)
        {
            if (!result) { result = std::move(next); return; }
            ComPtr<IUIAutomationCondition> combined;
            check(automation->CreateAndCondition(result.Get(), next.Get(), combined.GetAddressOf()),
                operation, "IUIAutomation::CreateAndCondition");
            result = std::move(combined);
        };
        if (selector.automation_id)
            append(make_property(automation.Get(), UIA_AutomationIdPropertyId, *selector.automation_id, operation));
        if (selector.name)
            append(make_property(automation.Get(), UIA_NamePropertyId, *selector.name, operation));
        if (selector.class_name)
            append(make_property(automation.Get(), UIA_ClassNamePropertyId, *selector.class_name, operation));
        if (selector.control_type)
            append(make_property(automation.Get(), UIA_ControlTypePropertyId, *selector.control_type, operation));
        return result;
    }

    ComPtr<IUIAutomationElementArray> Context::matches(WindowHandle handle, const Selector& selector) const
    {
        auto parent = root(handle);
        auto filter = condition(selector);
        ComPtr<IUIAutomationElementArray> elements;
        check(parent->FindAll(TreeScope_Subtree, filter.Get(), elements.GetAddressOf()),
            operation, "IUIAutomationElement::FindAll");
        return elements;
    }

    ComPtr<IUIAutomationElement> Context::unique(WindowHandle handle, const Selector& selector) const
    {
        auto elements = matches(handle, selector);
        int count = 0;
        check(elements->get_Length(&count), operation, "IUIAutomationElementArray::get_Length");
        if (count == 0)
            throw ErrorException(error(operation, "not_found", "No UI Automation element matched the selector",
                {{"window", handle}}));
        if (count != 1)
            throw ErrorException(error(operation, "ambiguous_target", "More than one UI Automation element matched",
                {{"window", handle}, {"matches", count}}));
        ComPtr<IUIAutomationElement> result;
        check(elements->GetElement(0, result.GetAddressOf()), operation,
            "IUIAutomationElementArray::GetElement");
        return result;
    }

    Element describe(IUIAutomationElement* element, std::string_view operation)
    {
        Element result;
        Bstr text;
        check(element->get_CurrentAutomationId(&text.value), operation, "IUIAutomationElement::get_CurrentAutomationId");
        result.automation_id = text.text(operation);
        SysFreeString(text.value); text.value = nullptr;
        check(element->get_CurrentName(&text.value), operation, "IUIAutomationElement::get_CurrentName");
        result.name = text.text(operation);
        SysFreeString(text.value); text.value = nullptr;
        check(element->get_CurrentClassName(&text.value), operation, "IUIAutomationElement::get_CurrentClassName");
        result.class_name = text.text(operation);
        CONTROLTYPEID type = 0;
        check(element->get_CurrentControlType(&type), operation, "IUIAutomationElement::get_CurrentControlType");
        result.control_type = type;
        BOOL enabled = FALSE;
        BOOL offscreen = FALSE;
        check(element->get_CurrentIsEnabled(&enabled), operation, "IUIAutomationElement::get_CurrentIsEnabled");
        check(element->get_CurrentIsOffscreen(&offscreen), operation, "IUIAutomationElement::get_CurrentIsOffscreen");
        result.enabled = enabled != FALSE;
        result.offscreen = offscreen != FALSE;
        RECT rectangle{};
        check(element->get_CurrentBoundingRectangle(&rectangle), operation,
            "IUIAutomationElement::get_CurrentBoundingRectangle");
        result.x = rectangle.left;
        result.y = rectangle.top;
        result.width = rectangle.right > rectangle.left ? rectangle.right - rectangle.left : 0;
        result.height = rectangle.bottom > rectangle.top ? rectangle.bottom - rectangle.top : 0;
        return result;
    }

    Result<std::vector<Element>> find(WindowHandle handle, const Selector& selector)
    {
        Context context("find");
        const auto matches = context.matches(handle, selector);
        int count = 0;
        check(matches->get_Length(&count), "find", "IUIAutomationElementArray::get_Length");
        std::vector<Element> result;
        result.reserve(static_cast<std::size_t>(count));
        for (int i = 0; i < count; ++i)
        {
            ComPtr<IUIAutomationElement> element;
            check(matches->GetElement(i, element.GetAddressOf()), "find", "IUIAutomationElementArray::GetElement");
            auto item = describe(element.Get(), "find");
            item.index = static_cast<std::uint32_t>(result.size());
            result.push_back(std::move(item));
        }
        return Result<std::vector<Element>>::success(std::move(result));
    }

    Result<Inspection> inspect(WindowHandle handle, std::uint32_t max_depth, std::uint32_t max_elements)
    {
        if (max_elements == 0 || max_elements > 10000 || max_depth > 64)
            return Result<Inspection>::failure(error("inspect", "validation_error",
                "max_elements must be 1..10000 and max_depth must be 0..64"));
        Context context("inspect");
        auto root = context.root(handle);
        ComPtr<IUIAutomationTreeWalker> walker;
        check(context.automation->get_ControlViewWalker(walker.GetAddressOf()),
            "inspect", "IUIAutomation::get_ControlViewWalker");

        std::deque<std::pair<ComPtr<IUIAutomationElement>, std::uint32_t>> queue;
        queue.emplace_back(std::move(root), 0);
        Inspection result;
        while (!queue.empty())
        {
            auto entry = std::move(queue.front());
            queue.pop_front();
            auto item = describe(entry.first.Get(), "inspect");
            item.depth = entry.second;
            item.index = static_cast<std::uint32_t>(result.elements.size());
            result.elements.push_back(std::move(item));

            ComPtr<IUIAutomationElement> child;
            check(walker->GetFirstChildElement(entry.first.Get(), child.GetAddressOf()),
                "inspect", "IUIAutomationTreeWalker::GetFirstChildElement");
            if (entry.second >= max_depth)
            {
                if (child) result.truncated = true;
                continue;
            }
            while (child)
            {
                if (result.elements.size() + queue.size() >= max_elements)
                {
                    result.truncated = true;
                    break;
                }
                queue.emplace_back(child, entry.second + 1);
                ComPtr<IUIAutomationElement> sibling;
                check(walker->GetNextSiblingElement(child.Get(), sibling.GetAddressOf()),
                    "inspect", "IUIAutomationTreeWalker::GetNextSiblingElement");
                child = std::move(sibling);
            }
        }
        return Result<Inspection>::success(std::move(result));
    }
}
