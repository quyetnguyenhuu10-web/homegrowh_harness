#include "job.h"
#include "../../error/error_schema.h"

#include <system_error>

namespace sandbox::detail::process::windows
{
    Result<unique_handle> create_process_job()
    {
        unique_handle job = own_handle(CreateJobObjectW(nullptr, nullptr));
        if (!job)
        {
            return Result<unique_handle>::failure(sandbox::detail::make_native_error(
                "CreateJobObjectW(sandbox process)", GetLastError()));
        }

        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!SetInformationJobObject(
                static_cast<HANDLE>(job.get()),
                JobObjectExtendedLimitInformation,
                &limits,
                sizeof(limits)))
        {
            return Result<unique_handle>::failure(sandbox::detail::make_native_error(
                "SetInformationJobObject(sandbox process)", GetLastError()));
        }
        return Result<unique_handle>::success(std::move(job));
    }

    Result<void> assign_process_to_job(HANDLE job, HANDLE process)
    {
        if (!AssignProcessToJobObject(job, process))
        {
            return Result<void>::failure(sandbox::detail::make_native_error(
                "AssignProcessToJobObject(sandbox process)", GetLastError()));
        }
        return Result<void>::success();
    }
}
