#pragma once

#include "native_handle.shared_leaf.h"
#include <file_lock>

namespace file_lock::detail::linux
{
    Result<std::unique_ptr<NativeHandle>> native_open(const std::string& path);
}
