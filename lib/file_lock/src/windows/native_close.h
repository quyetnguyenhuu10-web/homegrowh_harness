#pragma once

#include "native_handle.shared_leaf.h"
#include <file_lock>

namespace file_lock::detail::windows
{
    OperationResult native_close(NativeHandle& file);
}
