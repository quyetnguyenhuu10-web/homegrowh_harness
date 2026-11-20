#pragma once
#include "runtime_requirements.shared_leaf.h"
namespace sessions_v2::detail
{
// TOML loading is an independent operation, not part of the shared
// immutable native policy data structure.
RuntimeRequirements load_runtime_requirements(const std::filesystem::path& runtime_path);
} // namespace sessions_v2::detail
