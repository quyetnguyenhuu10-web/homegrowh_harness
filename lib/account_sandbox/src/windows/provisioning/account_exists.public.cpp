#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include "valid_local_name.h"
#include "account_exists_operation.h"

namespace account_sandbox::provisioning
{
    bool account_exists(const std::wstring& name)
    {
        return account_sandbox::detail::error_boundary([&] {
            steps::valid_local_name(name);
            return steps::account_exists_operation(name);
        });
    }
}
