#pragma once

#include "native_handle.shared_leaf.h"
#include <file_lock>

namespace file_lock::detail::windows
{
    OperationResult native_write(NativeHandle& file, std::string_view bytes);
}
