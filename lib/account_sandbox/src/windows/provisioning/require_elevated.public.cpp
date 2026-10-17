#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include "require_elevated_operation.h"

namespace account_sandbox::provisioning
{
    void require_elevated()
    {
        steps::require_elevated_operation();
    }
}
