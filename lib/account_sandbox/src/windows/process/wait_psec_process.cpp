#include "wait_psec_process.h"
#include "error/error.shared_leaf.h"
namespace account_sandbox::detail
{
DWORD wait_psec_process(HANDLE process, HANDLE stop_event, HANDLE io_failure,
        DWORD timeout)
    {
        const HANDLE waits[]{process, stop_event, io_failure ? io_failure : stop_event};
        return WaitForMultipleObjects(io_failure ? 3 : 2, waits, FALSE, timeout);
    }
}
