#include "current_token.h"
#include "error/error.shared_leaf.h"

namespace account_sandbox::detail
{
HANDLE current_token()
{
    HANDLE raw = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE |
        TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_DEFAULT |
        TOKEN_ADJUST_PRIVILEGES, &raw)) fail("OpenProcessToken");
    return raw;
}
}
