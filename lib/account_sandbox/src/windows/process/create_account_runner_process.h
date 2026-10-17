#pragma once
#include "error/error.shared_leaf.h"
#include <Windows.h>
#include <filesystem>
#include <vector>
#include <cstdint>
namespace account_sandbox::detail
{
    PROCESS_INFORMATION create_account_runner_process(const request&, const std::filesystem::path&, const std::filesystem::path&, std::vector<wchar_t>&);
}
