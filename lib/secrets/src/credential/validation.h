#pragma once

#include "error/error.shared_leaf.h"

namespace secrets::detail
{
// Pure generic input checks. Public owns sequencing before Windows storage;
// existing Linux storage keeps its own caller sequence unchanged.
SecretOperationResult validate_inputs(const char* operation, const std::string& signature,
                                      const std::string* value = nullptr);
} // namespace secrets::detail
