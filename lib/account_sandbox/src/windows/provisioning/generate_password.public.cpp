#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include "generate_password_operation.h"

namespace account_sandbox::provisioning
{
    std::wstring generate_password()
    {
        return steps::generate_password_operation();
    }
}
