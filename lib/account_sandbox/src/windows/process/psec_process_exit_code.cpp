#include "psec_process_exit_code.h"
#include "error/error.shared_leaf.h"
namespace account_sandbox::detail
{
DWORD psec_process_exit_code(HANDLE process)
    {
        DWORD code = 0;
        if (!GetExitCodeProcess(process, &code)) fail("GetExitCodeProcess(PSEC child)");
        return code;
    }
}
