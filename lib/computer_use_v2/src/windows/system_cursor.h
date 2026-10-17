#pragma once

#include "native_error.shared_leaf.h"

#include <cstdint>
#include <string_view>

namespace computer_use_v2::detail::windows
{
    // Returns an owned exclusive cursor lease; release restores Windows cursors.
    NativeResult<std::uintptr_t> apply_cursor_shape(std::wstring_view filename);
    NativeResult<std::uintptr_t> apply_cursor_theme();
    NativeOperationResult refresh_cursor_theme(std::uintptr_t lease);
    void restore_system_cursor(std::uintptr_t lease) noexcept;
}
