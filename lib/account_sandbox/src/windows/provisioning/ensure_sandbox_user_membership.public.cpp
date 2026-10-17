#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include "ensure_sandbox_user_membership_operation.h"

namespace account_sandbox::provisioning
{
    void ensure_sandbox_user_membership(const std::wstring& group, const std::wstring& name)
    {
        account_sandbox::detail::error_boundary([&] { steps::ensure_sandbox_user_membership_operation(group, name); });
    }
}
