#pragma once

#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <Windows.h>

#include <sandbox>
#include "../../access/registry.h"

#include "raii.h"
#include "../../access/bound_permission.h"

#include <vector>

namespace sandbox::detail::process::windows
{
    class appcontainer_security final
    {
    public:
        appcontainer_security() = default;

        [[nodiscard]] Result<void> initialize(
            const std::vector<bound_permission>& permissions,
            network_access network);

        appcontainer_security(const appcontainer_security&) = delete;
        appcontainer_security& operator=(const appcontainer_security&) = delete;
        appcontainer_security(appcontainer_security&&) = delete;
        appcontainer_security& operator=(appcontainer_security&&) = delete;

        [[nodiscard]] Result<void> apply(
            LPPROC_THREAD_ATTRIBUTE_LIST attributes) const;

    private:
        unique_sid appcontainer_sid_;
        std::vector<unique_local_memory> capability_sid_storage_;
        std::vector<std::vector<unsigned char>> capability_buffer_storage_;
        std::vector<SID_AND_ATTRIBUTES> capabilities_;
        SECURITY_CAPABILITIES security_{};
    };
}
