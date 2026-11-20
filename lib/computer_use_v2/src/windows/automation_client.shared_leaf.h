#pragma once

// @shared-leaf-reason: Provides apartment and COM RAII wrappers used across multiple UIAutomation interaction leaves.
// @shared-leaf-alternatives: Duplicating thread COM initialization and smart pointer wrappers in each leaf would risk mismatched apartment state and leak resources.

#include <Windows.h>
#include <OleAuto.h>
#include <UIAutomation.h>
#include <wrl/client.h>

namespace computer_use_v2::detail::windows
{
    // Narrow shared primitive: current-thread COM apartment lifetime only.
    // It owns no UIA workflow and does not depend on any other internal file.
    class ComApartment final
    {
    public:
        ComApartment() noexcept
            : result_(CoInitializeEx(nullptr, COINIT_MULTITHREADED)),
              owns_(SUCCEEDED(result_))
        {
        }

        ~ComApartment() noexcept
        {
            if (owns_) CoUninitialize();
        }

        ComApartment(const ComApartment&) = delete;
        ComApartment& operator=(const ComApartment&) = delete;

        [[nodiscard]] HRESULT result() const noexcept { return result_; }
        [[nodiscard]] bool usable() const noexcept
        {
            return SUCCEEDED(result_) || result_ == RPC_E_CHANGED_MODE;
        }

    private:
        HRESULT result_ = E_FAIL;
        bool owns_ = false;
    };
}
