#include "open_worker_executable_access.h"
#include "error/error.shared_leaf.h"
namespace account_sandbox::detail
{
HANDLE open_worker_executable_access(const std::filesystem::path& executable)
    {
        HANDLE opened = CreateFileW(executable.c_str(), FILE_EXECUTE | FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (!opened || opened == INVALID_HANDLE_VALUE)
            fail("CreateFileW(executable execute/read attributes)", executable);
        return opened;
    }
}
