#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include "valid_local_name.h"
#include "account_exists_operation.h"
#include "add_local_account.h"
#include "verify_local_user.h"

namespace account_sandbox::provisioning
{
    bool ensure_local_account(const std::wstring& name, const std::wstring& password)
    {
        return account_sandbox::detail::error_boundary([&] {
            steps::valid_local_name(name);
            if (password.empty()) account_sandbox::detail::invalid("Sandbox account password is required");
            const bool existed = steps::account_exists_operation(name);
            if (!existed) steps::add_local_account(name, password);
            steps::verify_local_user(name, password);
            return !existed;
        });
    }
}
