#include "set_worker_private_desktop.h"
#include "error/error.shared_leaf.h"
namespace account_sandbox::detail
{
void set_worker_private_desktop(const wchar_t* desktop_name)
    {
        if (!SetEnvironmentVariableW(L"HH_ACCOUNT_PRIVATE_DESKTOP", desktop_name))
            fail("SetEnvironmentVariableW(private desktop)");
    }
}
