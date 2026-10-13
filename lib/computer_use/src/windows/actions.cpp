#include "uia_internal.h"
#include "utf.h"

#include <OleAuto.h>
#include <limits>
#include <string>
#include <utility>

namespace computer_use::detail::windows
{
    namespace
    {
        template <typename Pattern>
        ComPtr<Pattern> pattern(IUIAutomationElement* element, PATTERNID id,
            std::string_view operation, const char* name)
        {
            ComPtr<Pattern> result;
            const HRESULT hr = element->GetCurrentPatternAs(id, __uuidof(Pattern),
                reinterpret_cast<void**>(result.GetAddressOf()));
            if (hr == UIA_E_NOTSUPPORTED || hr == E_NOINTERFACE || (SUCCEEDED(hr) && !result))
                throw ErrorException(error(operation, "unsupported_operation", "Element does not support the requested UIA pattern",
                    {{"pattern", name}, {"code", static_cast<std::uint32_t>(hr)}, {"category", "hresult"}}));
            check(hr, operation, "IUIAutomationElement::GetCurrentPatternAs");
            return result;
        }

        OperationResult completed()
        {
            return OperationResult::success(std::monostate{});
        }
    }

    Result<std::string> read_value(WindowHandle handle, const Selector& selector)
    {
        Context context("read_value");
        auto element = context.unique(handle, selector);
        auto value = pattern<IUIAutomationValuePattern>(element.Get(), UIA_ValuePatternId,
            "read_value", "ValuePattern");
        BSTR raw = nullptr;
        const HRESULT hr = value->get_CurrentValue(&raw);
        if (FAILED(hr))
        {
            SysFreeString(raw);
            check(hr, "read_value", "IUIAutomationValuePattern::get_CurrentValue");
        }
        try
        {
            const std::string result = raw ? utf8({raw, SysStringLen(raw)}, "read_value") : "";
            SysFreeString(raw);
            return Result<std::string>::success(result);
        }
        catch (...)
        {
            SysFreeString(raw);
            throw;
        }
    }

    Result<std::string> read_text(WindowHandle handle, const Selector& selector, std::uint32_t max_characters)
    {
        if (max_characters == 0 || max_characters > 1048576)
            return Result<std::string>::failure(error("read_text", "validation_error",
                "max_characters must be 1..1048576"));
        Context context("read_text");
        auto element = context.unique(handle, selector);
        auto pattern_value = pattern<IUIAutomationTextPattern>(element.Get(),
            UIA_TextPatternId, "read_text", "TextPattern");
        ComPtr<IUIAutomationTextRange> range;
        check(pattern_value->get_DocumentRange(range.GetAddressOf()),
            "read_text", "IUIAutomationTextPattern::get_DocumentRange");
        BSTR raw = nullptr;
        const HRESULT hr = range->GetText(static_cast<int>(max_characters), &raw);
        if (FAILED(hr))
        {
            SysFreeString(raw);
            check(hr, "read_text", "IUIAutomationTextRange::GetText");
        }
        try
        {
            const std::string text = raw ? utf8({raw, SysStringLen(raw)}, "read_text") : "";
            SysFreeString(raw);
            return Result<std::string>::success(text);
        }
        catch (...)
        {
            SysFreeString(raw);
            throw;
        }
    }

    OperationResult select_text(WindowHandle handle, const Selector& selector,
        std::string_view query, bool case_sensitive)
    {
        if (query.empty() || query.size() > 8192)
            return OperationResult::failure(error("select_text", "validation_error",
                "Search text must be 1..8192 UTF-8 bytes"));
        const auto text = wide(query, "select_text");
        if (text.size() > std::numeric_limits<UINT>::max())
            return OperationResult::failure(error("select_text", "validation_error",
                "Search text exceeds BSTR capacity"));
        Context context("select_text");
        auto element = context.unique(handle, selector);
        auto text_pattern = pattern<IUIAutomationTextPattern>(element.Get(),
            UIA_TextPatternId, "select_text", "TextPattern");
        ComPtr<IUIAutomationTextRange> document;
        check(text_pattern->get_DocumentRange(document.GetAddressOf()),
            "select_text", "IUIAutomationTextPattern::get_DocumentRange");
        BSTR needle = SysAllocStringLen(text.data(), static_cast<UINT>(text.size()));
        if (!needle)
            throw ErrorException(os_error("select_text", "SysAllocStringLen", ERROR_OUTOFMEMORY, "win32"));
        ComPtr<IUIAutomationTextRange> match;
        const HRESULT found = document->FindText(needle, FALSE, case_sensitive ? FALSE : TRUE,
            match.GetAddressOf());
        SysFreeString(needle);
        check(found, "select_text", "IUIAutomationTextRange::FindText");
        if (!match)
            return OperationResult::failure(error("select_text", "not_found",
                "Requested text is not present in the UIA document"));
        check(match->Select(), "select_text", "IUIAutomationTextRange::Select");
        return completed();
    }

    OperationResult scroll(WindowHandle handle, const Selector& selector,
        ScrollStep horizontal, ScrollStep vertical)
    {
        const auto map = [](ScrollStep step) -> std::optional<ScrollAmount>
        {
            switch (step)
            {
            case ScrollStep::none: return ScrollAmount_NoAmount;
            case ScrollStep::small_decrement: return ScrollAmount_SmallDecrement;
            case ScrollStep::large_decrement: return ScrollAmount_LargeDecrement;
            case ScrollStep::small_increment: return ScrollAmount_SmallIncrement;
            case ScrollStep::large_increment: return ScrollAmount_LargeIncrement;
            }
            return std::nullopt;
        };
        const auto x = map(horizontal);
        const auto y = map(vertical);
        if (!x || !y || (horizontal == ScrollStep::none && vertical == ScrollStep::none))
            return OperationResult::failure(error("scroll", "validation_error", "Invalid or empty scroll direction"));
        Context context("scroll");
        auto element = context.unique(handle, selector);
        auto pattern_value = pattern<IUIAutomationScrollPattern>(element.Get(),
            UIA_ScrollPatternId, "scroll", "ScrollPattern");
        check(pattern_value->Scroll(*x, *y), "scroll", "IUIAutomationScrollPattern::Scroll");
        return completed();
    }

    OperationResult act(WindowHandle handle, const Selector& selector, const Action& action)
    {
        if (action.kind != ActionKind::set_value && !action.value.empty())
            return OperationResult::failure(error("act", "validation_error",
                "Action value is accepted only for set_value"));

        Context context("act");
        auto element = context.unique(handle, selector);
        switch (action.kind)
        {
        case ActionKind::invoke:
        {
            auto invoke = pattern<IUIAutomationInvokePattern>(element.Get(), UIA_InvokePatternId, "act", "InvokePattern");
            check(invoke->Invoke(), "act", "IUIAutomationInvokePattern::Invoke");
            return completed();
        }
        case ActionKind::set_value:
        {
            auto value = pattern<IUIAutomationValuePattern>(element.Get(), UIA_ValuePatternId, "act", "ValuePattern");
            BOOL readonly = FALSE;
            check(value->get_CurrentIsReadOnly(&readonly), "act", "IUIAutomationValuePattern::get_CurrentIsReadOnly");
            if (readonly)
                return OperationResult::failure(error("act", "unsupported_operation", "Element's ValuePattern is read-only"));
            const auto text = wide(action.value, "act");
            if (text.size() > std::numeric_limits<UINT>::max())
                return OperationResult::failure(error("act", "validation_error", "Text exceeds BSTR size limit"));
            const BSTR string = SysAllocStringLen(text.data(), static_cast<UINT>(text.size()));
            if (!string)
                throw ErrorException(os_error("act", "SysAllocStringLen", ERROR_OUTOFMEMORY, "win32"));
            const HRESULT hr = value->SetValue(string);
            SysFreeString(string);
            check(hr, "act", "IUIAutomationValuePattern::SetValue");
            return completed();
        }
        case ActionKind::toggle_on:
        case ActionKind::toggle_off:
        {
            auto toggle = pattern<IUIAutomationTogglePattern>(element.Get(), UIA_TogglePatternId, "act", "TogglePattern");
            ToggleState state = ToggleState_Indeterminate;
            check(toggle->get_CurrentToggleState(&state), "act", "IUIAutomationTogglePattern::get_CurrentToggleState");
            if (state == ToggleState_Indeterminate)
                return OperationResult::failure(error("act", "unsupported_operation", "Cannot deterministically set an indeterminate toggle"));
            if ((action.kind == ActionKind::toggle_on && state == ToggleState_Off)
                || (action.kind == ActionKind::toggle_off && state == ToggleState_On))
                check(toggle->Toggle(), "act", "IUIAutomationTogglePattern::Toggle");
            return completed();
        }
        case ActionKind::select:
        {
            auto select = pattern<IUIAutomationSelectionItemPattern>(element.Get(),
                UIA_SelectionItemPatternId, "act", "SelectionItemPattern");
            check(select->Select(), "act", "IUIAutomationSelectionItemPattern::Select");
            return completed();
        }
        case ActionKind::expand:
        case ActionKind::collapse:
        {
            auto expand = pattern<IUIAutomationExpandCollapsePattern>(element.Get(),
                UIA_ExpandCollapsePatternId, "act", "ExpandCollapsePattern");
            if (action.kind == ActionKind::expand)
                check(expand->Expand(), "act", "IUIAutomationExpandCollapsePattern::Expand");
            else
                check(expand->Collapse(), "act", "IUIAutomationExpandCollapsePattern::Collapse");
            return completed();
        }
        case ActionKind::scroll_into_view:
        {
            auto scroll = pattern<IUIAutomationScrollItemPattern>(element.Get(),
                UIA_ScrollItemPatternId, "act", "ScrollItemPattern");
            check(scroll->ScrollIntoView(), "act", "IUIAutomationScrollItemPattern::ScrollIntoView");
            return completed();
        }
        case ActionKind::focus:
            check(element->SetFocus(), "act", "IUIAutomationElement::SetFocus");
            return completed();
        }
        return OperationResult::failure(error("act", "validation_error", "Unknown ActionKind"));
    }

    Result<Point> clickable_point(WindowHandle handle, const Selector& selector)
    {
        Context context("clickable_point");
        auto element = context.unique(handle, selector);
        POINT point{};
        BOOL clickable = FALSE;
        check(element->GetClickablePoint(&point, &clickable), "clickable_point",
            "IUIAutomationElement::GetClickablePoint");
        if (!clickable)
            return Result<Point>::failure(error("clickable_point", "unsupported_operation",
                "UI Automation did not provide a clickable point"));
        return Result<Point>::success(Point{point.x, point.y});
    }
}
