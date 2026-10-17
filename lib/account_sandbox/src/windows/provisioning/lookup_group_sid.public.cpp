#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include "lookup_group_sid_operation.h"

namespace account_sandbox::provisioning
{
    std::wstring lookup_group_sid(const std::wstring& name)
    {
        return account_sandbox::detail::error_boundary([&] { return steps::lookup_group_sid_operation(name); });
    }
}
