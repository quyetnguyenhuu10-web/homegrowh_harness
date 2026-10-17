#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include <Windows.h>
#include <fwpmu.h>
#include <utility>

namespace account_sandbox
{
    network_policy::~network_policy() noexcept
    {
        if (!engine_) return;
        const auto code = FwpmEngineClose0(static_cast<HANDLE>(engine_));
        detail::record_cleanup("FwpmEngineClose0(network)", code, "wfp");
        engine_ = nullptr;
    }

    network_policy::network_policy(network_policy&& other) noexcept
        : engine_(std::exchange(other.engine_, nullptr)) {}

    network_policy& network_policy::operator=(network_policy&& other) noexcept
    {
        if (this == &other) return *this;
        if (engine_)
        {
            const auto code = FwpmEngineClose0(static_cast<HANDLE>(engine_));
            detail::record_cleanup("FwpmEngineClose0(network move)", code, "wfp");
        }
        engine_ = std::exchange(other.engine_, nullptr);
        return *this;
    }

}
