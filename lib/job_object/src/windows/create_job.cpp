#include "create_job.h"
namespace job_object::detail {
Result<HANDLE> create_job() {
    HANDLE job = CreateJobObjectW(nullptr,nullptr);
    if(!job) return Result<HANDLE>::failure({"job_object","create_job","system_error",
        "CreateJobObjectW failed",{{{"api","CreateJobObjectW"},{"code",GetLastError()},{"category","win32"}}},{}});
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info{};
    info.BasicLimitInformation.LimitFlags=JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if(!SetInformationJobObject(job,JobObjectExtendedLimitInformation,&info,sizeof(info))) {
        auto code=GetLastError();
        CloseHandle(job);
        return Result<HANDLE>::failure({"job_object","create_job","system_error",
            "SetInformationJobObject failed",{{{"api","SetInformationJobObject"},{"code",code},{"category","win32"}}},{}});
    }
    return Result<HANDLE>::success(job);
}}
