#pragma once
#include "error/error.shared_leaf.h"
#include <Windows.h>
#include <filesystem>
#include <vector>
#include <cstdint>
namespace account_sandbox::detail
{
    DWORD wait_psec_process(HANDLE, HANDLE, HANDLE, DWORD);
}
