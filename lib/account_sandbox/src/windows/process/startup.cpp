#include "startup.h"
#include "error/error.shared_leaf.h"

namespace account_sandbox::detail
{
    process_startup::process_startup(const STARTUPINFOW& basic, HANDLE job, HANDLE environment,
        const std::vector<HANDLE>& inherited, HPCON console)
        : environment_(environment), job_(job), inherited_(inherited)
    {
        info.StartupInfo = basic;
        info.StartupInfo.cb = sizeof(info);
        const DWORD count = (job ? 1 : 0) + (environment ? 1 : 0) + (inherited.empty() ? 0 : 1) + (console ? 1 : 0);
        SIZE_T bytes = 0;
        if (InitializeProcThreadAttributeList(nullptr, count, 0, &bytes) ||
            GetLastError() != ERROR_INSUFFICIENT_BUFFER || !bytes)
            fail("InitializeProcThreadAttributeList(size)");
        storage_.resize((bytes + sizeof(std::uintptr_t) - 1) / sizeof(std::uintptr_t));
        auto list = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage_.data());
        if (!InitializeProcThreadAttributeList(list, count, 0, &bytes))
            fail("InitializeProcThreadAttributeList");
        try
        {
            // Documented enum slot 35 | PROC_THREAD_ATTRIBUTE_INPUT, as used
            // by the Microsoft MXC PSEC backend with older Windows SDKs.
            constexpr DWORD_PTR security_environment_attribute = 35 | 0x00020000;
            if (environment && !UpdateProcThreadAttribute(list, 0, security_environment_attribute,
                &environment_, sizeof(environment_), nullptr, nullptr))
                fail("UpdateProcThreadAttribute(SecurityEnvironment)");
            if (job && !UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                &job_, sizeof(job_), nullptr, nullptr))
                fail("UpdateProcThreadAttribute(JobList)");
            if (!inherited.empty() && !UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                inherited_.data(), inherited_.size() * sizeof(HANDLE), nullptr, nullptr))
                fail("UpdateProcThreadAttribute(HandleList)");
            if (console && !UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                console, sizeof(console), nullptr, nullptr)) fail("UpdateProcThreadAttribute(PseudoConsole)");
        }
        catch (...) { DeleteProcThreadAttributeList(list); throw; }
        info.lpAttributeList = list;
    }
    process_startup::~process_startup()
    { if (info.lpAttributeList) DeleteProcThreadAttributeList(info.lpAttributeList); }
}
