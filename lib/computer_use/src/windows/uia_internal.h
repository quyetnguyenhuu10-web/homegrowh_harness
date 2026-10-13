#pragma once

#include "backend.h"

#include <Windows.h>
#include <ole2.h>
#include <UIAutomation.h>
#include <wrl/client.h>

#include <string_view>

namespace computer_use::detail::windows
{
    using Microsoft::WRL::ComPtr;

    void check(HRESULT hr, std::string_view operation, const char* api);

    struct Context final
    {
        explicit Context(std::string_view operation);
        ~Context() noexcept;
        Context(const Context&) = delete;
        Context& operator=(const Context&) = delete;

        ComPtr<IUIAutomation> automation;
        ComPtr<IUIAutomationElement> root(WindowHandle handle) const;
        ComPtr<IUIAutomationCondition> condition(const Selector& selector) const;
        ComPtr<IUIAutomationElementArray> matches(WindowHandle handle, const Selector& selector) const;
        ComPtr<IUIAutomationElement> unique(WindowHandle handle, const Selector& selector) const;
        std::string operation;

    private:
        bool initialized_ = false;
    };

    Element describe(IUIAutomationElement* element, std::string_view operation);
}
