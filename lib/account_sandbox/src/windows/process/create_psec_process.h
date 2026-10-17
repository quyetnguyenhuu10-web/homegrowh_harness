#pragma once
#include "error/error.shared_leaf.h"
#include <Windows.h>
#include <filesystem>
#include <vector>
#include <cstdint>
namespace account_sandbox::detail
{
    PROCESS_INFORMATION create_psec_process(const std::filesystem::path&, wchar_t*, DWORD, bool, void*, const std::filesystem::path&, STARTUPINFOEXW&);
}
