#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include <Windows.h>
#include <fwpmu.h>
#include <utility>

namespace account_sandbox
{
    Result<void> network_policy::close() noexcept
    {
        if (!engine_) return Result<void>::success();
        const auto code = FwpmEngineClose0(static_cast<HANDLE>(
            std::exchange(engine_, nullptr)));
        if (code != ERROR_SUCCESS)
            return Result<void>::failure(detail::native_error("FwpmEngineClose0(network)", code, "wfp"));
        return Result<void>::success();
    }

}
