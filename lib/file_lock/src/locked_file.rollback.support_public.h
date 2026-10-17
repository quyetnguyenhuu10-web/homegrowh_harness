#pragma once

#include <file_lock>
#include <string>

#if defined(_WIN32)
#include "windows/native_handle.shared_leaf.h"
#else
#include "linux/native_handle.shared_leaf.h"
#endif

namespace file_lock::detail
{
    // Public-owned rollback orchestration reused by restore, close and destructor.
    OperationResult rollback(NativeHandle& file, const std::string& original, bool& dirty);
}
