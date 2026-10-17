#include "service_ready.h"
#include "../error.shared_leaf.h"

#include <Windows.h>
#include <optional>
#include <utility>

namespace terminal::detail
{
    std::uint32_t mark_service_ready(std::uint64_t inherited_event)
    {
        const auto event = reinterpret_cast<HANDLE>(static_cast<std::uintptr_t>(inherited_event));
        std::optional<Error> failure;
        if (!SetEvent(event)) failure = native_error("SetEvent(service ready)", GetLastError());
        if (!CloseHandle(event)) {
            auto error = native_error("CloseHandle(inherited ready)", GetLastError());
            if (failure) failure->causes.push_back(std::move(error)); else failure = std::move(error);
        }
        if (failure) throw ErrorException(std::move(*failure));
        return GetCurrentProcessId();
    }
}
