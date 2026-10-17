#pragma once

#include "native_handle.shared_leaf.h"
#include <file_lock>

namespace file_lock::detail
{
    Result<std::string> native_read(NativeHandle& file);
}
