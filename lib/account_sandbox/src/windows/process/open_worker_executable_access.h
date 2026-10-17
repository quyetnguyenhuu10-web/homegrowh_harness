#pragma once
#include "error/error.shared_leaf.h"
#include <Windows.h>
#include <filesystem>
#include <vector>
#include <cstdint>
namespace account_sandbox::detail
{
    HANDLE open_worker_executable_access(const std::filesystem::path&);
}
