#include "clear_runner_diagnostic.h"
#include "error/error.shared_leaf.h"
namespace account_sandbox::detail
{
void clear_runner_diagnostic(const std::filesystem::path& workspace)
    {
        const auto path = workspace / L"account_sandbox_runner_diagnostic.txt";
        if (!DeleteFileW(path.c_str()))
        {
            const auto code = GetLastError();
            if (code != ERROR_FILE_NOT_FOUND) throw failure("DeleteFileW(stale runner diagnostic)", code, path);
        }
    }
}
