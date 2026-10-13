#pragma once
#include <Windows.h>
#include <vector>
#include <cstdint>

namespace account_sandbox::detail
{
    class process_startup final
    {
        HANDLE environment_;
        HANDLE job_;
        std::vector<HANDLE> inherited_;
        std::vector<std::uintptr_t> storage_;
    public:
        STARTUPINFOEXW info{};
        process_startup(const STARTUPINFOW&, HANDLE job, HANDLE environment,
            const std::vector<HANDLE>& inherited, HPCON console = nullptr);
        ~process_startup();
        process_startup(const process_startup&) = delete;
        process_startup& operator=(const process_startup&) = delete;
    };
}
