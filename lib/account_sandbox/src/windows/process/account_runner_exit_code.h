#pragma once
#include "error/error.shared_leaf.h"
#include <Windows.h>
#include <filesystem>
#include <vector>
#include <cstdint>
namespace account_sandbox::detail
{
    DWORD account_runner_exit_code(HANDLE);
}
