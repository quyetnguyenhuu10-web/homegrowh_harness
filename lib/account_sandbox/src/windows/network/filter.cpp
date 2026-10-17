#include "filter.h"
#include "error/error.shared_leaf.h"

namespace account_sandbox::detail
{
    void add_network_block_filter(HANDLE engine, const GUID& sublayer,
        const GUID& layer, FWPM_FILTER_CONDITION0* condition)
    {
        FWPM_FILTER0 filter{};
        filter.displayData.name = const_cast<wchar_t*>(L"Homegrowh account network deny");
        filter.displayData.description = const_cast<wchar_t*>(
            L"Temporary network block scoped to a dedicated sandbox account SID");
        filter.layerKey = layer;
        filter.subLayerKey = sublayer;
        filter.action.type = FWP_ACTION_BLOCK;
        filter.weight.type = FWP_EMPTY;
        filter.numFilterConditions = 1;
        filter.filterCondition = condition;
        const auto status = FwpmFilterAdd0(engine, &filter, nullptr, nullptr);
        if (status != ERROR_SUCCESS)
            throw ErrorException(native_error("FwpmFilterAdd0(network SID block)", status, "wfp"));
    }
}
