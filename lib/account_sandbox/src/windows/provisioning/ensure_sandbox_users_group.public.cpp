#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include "ensure_sandbox_users_group_operation.h"

namespace account_sandbox::provisioning
{
    void ensure_sandbox_users_group(const std::wstring& name)
    {
        account_sandbox::detail::error_boundary([&] { steps::ensure_sandbox_users_group_operation(name); });
    }
}
