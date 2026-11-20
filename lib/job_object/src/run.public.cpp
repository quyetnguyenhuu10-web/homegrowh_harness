#include <job_object>
#include "windows/create_job.h"
#include "windows/spawn.h"
#include <Windows.h>

namespace job_object
{
namespace
{
class handle
{
    HANDLE value_;

  public:
    explicit handle(HANDLE v) : value_(v) {}
    ~handle()
    {
        if (value_)
            CloseHandle(value_);
    }
    handle(const handle&) = delete;
    handle& operator=(const handle&) = delete;
    HANDLE get() const { return value_; }
};
Error error(const char* op, const char* api, DWORD code)
{
    return {"job_object",
            op,
            "system_error",
            std::string(api) + " failed",
            {{{"api", api}, {"code", code}, {"category", "win32"}}},
            {}};
}
} // namespace
Result<std::uint32_t> run(const std::vector<std::wstring>& argv, std::optional<std::uint32_t> parent_pid)
{
    handle parent(parent_pid ? OpenProcess(SYNCHRONIZE, FALSE, *parent_pid) : nullptr);
    if (parent_pid && !parent.get())
        return Result<std::uint32_t>::failure(error("run", "OpenProcess(parent)", GetLastError()));
    auto created = detail::create_job();
    if (!created)
        return Result<std::uint32_t>::failure(std::move(*created.error));
    handle job(*created.value);
    auto started = detail::spawn(argv);
    if (!started)
        return Result<std::uint32_t>::failure(std::move(*started.error));
    handle process(started.value->hProcess), thread(started.value->hThread);
    if (!AssignProcessToJobObject(job.get(), process.get()))
    {
        auto code = GetLastError();
        TerminateProcess(process.get(), ERROR_PROCESS_ABORTED);
        WaitForSingleObject(process.get(), INFINITE);
        return Result<std::uint32_t>::failure(error("run", "AssignProcessToJobObject", code));
    }
    if (ResumeThread(thread.get()) == static_cast<DWORD>(-1))
    {
        auto code = GetLastError();
        TerminateJobObject(job.get(), ERROR_PROCESS_ABORTED);
        return Result<std::uint32_t>::failure(error("run", "ResumeThread", code));
    }
    // The Job handle belongs ONLY to this supervisor. If its Host parent is
    // killed without invoking Desktop shutdown, Windows signals the retained
    // parent HANDLE and we terminate the entire native/Electron subtree.
    if (parent.get())
    {
        HANDLE waiters[]{process.get(), parent.get()};
        DWORD waited = WaitForMultipleObjects(2, waiters, FALSE, INFINITE);
        if (waited == WAIT_OBJECT_0 + 1)
        {
            TerminateJobObject(job.get(), ERROR_PROCESS_ABORTED);
            WaitForSingleObject(process.get(), INFINITE);
            return Result<std::uint32_t>::success(ERROR_PROCESS_ABORTED);
        }
        if (waited != WAIT_OBJECT_0)
            return Result<std::uint32_t>::failure(error("run", "WaitForMultipleObjects", GetLastError()));
    }
    else if (WaitForSingleObject(process.get(), INFINITE) != WAIT_OBJECT_0)
        return Result<std::uint32_t>::failure(error("run", "WaitForSingleObject", GetLastError()));
    DWORD exit_code = 0;
    if (!GetExitCodeProcess(process.get(), &exit_code))
        return Result<std::uint32_t>::failure(error("run", "GetExitCodeProcess", GetLastError()));
    return Result<std::uint32_t>::success(exit_code);
}
} // namespace job_object
