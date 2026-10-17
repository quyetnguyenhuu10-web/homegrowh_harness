#pragma once
#include "error/error.shared_leaf.h"
#include <Windows.h>
#include <filesystem>
#include <vector>
#include <cstdint>
namespace account_sandbox::detail
{
    void clear_runner_diagnostic(const std::filesystem::path&);
}
