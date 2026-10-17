#pragma once
#include <Windows.h>
#include <fwpmu.h>

namespace account_sandbox::detail
{
    // A single WFP native operation. No dependency on other leaf functions.
    void add_network_block_filter(HANDLE engine, const GUID& sublayer,
        const GUID& layer, FWPM_FILTER_CONDITION0* condition);
}
