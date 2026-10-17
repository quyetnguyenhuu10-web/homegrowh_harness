#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include "valid_local_name.h"
#include "account_exists_operation.h"
#include "set_local_account_password.h"
#include "verify_local_user.h"

namespace account_sandbox::provisioning
{
    void reset_local_account_password(const std::wstring& name, const std::wstring& password)
    {
        account_sandbox::detail::error_boundary([&] {
            steps::valid_local_name(name);
            if (password.empty()) account_sandbox::detail::invalid("Sandbox account password is required");
            if (!steps::account_exists_operation(name))
                account_sandbox::detail::invalid("Cannot reset a sandbox account that does not exist");
            steps::set_local_account_password(name, password);
            steps::verify_local_user(name, password);
        });
    }
}
