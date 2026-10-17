#pragma once
#include "runtime_types.shared_leaf.h"
namespace tool_runtime::detail {
    Result<runtime_requirements> load_runtime_requirements(const std::filesystem::path& settings_path);
}
