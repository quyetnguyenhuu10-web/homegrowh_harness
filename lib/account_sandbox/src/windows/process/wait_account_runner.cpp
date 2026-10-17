#include "wait_account_runner.h"
#include "error/error.shared_leaf.h"
namespace account_sandbox::detail
{
DWORD wait_account_runner(HANDLE process, HANDLE stop, HANDLE io_failed,
        bool has_stdio, std::uint32_t timeout)
    {
        const HANDLE events[]{process, stop, has_stdio ? io_failed : stop};
        return WaitForMultipleObjects(has_stdio ? 3 : 2, events, FALSE,
            timeout > MAXDWORD - 5000 ? MAXDWORD : timeout + 5000);
    }
}
