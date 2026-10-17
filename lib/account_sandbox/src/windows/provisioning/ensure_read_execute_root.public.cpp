#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include "ensure_read_execute_root_operation.h"

namespace account_sandbox::provisioning
{
    bool ensure_read_execute_root(const std::filesystem::path& path, const std::wstring& sid)
    {
        return account_sandbox::detail::error_boundary([&] { return steps::ensure_read_execute_root_operation(path, sid); });
    }
}
