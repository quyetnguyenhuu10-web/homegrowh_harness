#include <computer_use_v2>

#include "windows/system_cursor.h"

#include <utility>

namespace computer_use_v2
{
    CursorShapeScope::CursorShapeScope(CursorShapeScope&& other) noexcept
        : lease_(std::exchange(other.lease_, 0)) {}

    CursorShapeScope& CursorShapeScope::operator=(CursorShapeScope&& other) noexcept
    {
        if (this != &other)
        {
            detail::windows::restore_system_cursor(lease_);
            lease_ = std::exchange(other.lease_, 0);
        }
        return *this;
    }

    CursorShapeScope::~CursorShapeScope() noexcept
    {
        detail::windows::restore_system_cursor(lease_);
    }

    OperationResult CursorShapeScope::refresh_theme()
    {
        if (!lease_) return OperationResult::failure({
            "computer_use_v2", "refresh_cursor_theme", "session_inactive",
            "Cursor theme lease has already ended", {}, {}});
        const auto result = detail::windows::refresh_cursor_theme(lease_);
        if (!result)
        {
            const auto& error = *result.error;
            return OperationResult::failure({
                "computer_use_v2", "refresh_cursor_theme", error.type, error.message,
                {{{"api", error.api}, {"category", error.category},
                    {"code", error.code}, {"native_operation", error.operation}}}, {}});
        }
        return OperationResult::success(std::monostate{});
    }

    Result<CursorShapeScope> set_cursor_shape(std::wstring_view filename)
    {
        auto activated = detail::windows::apply_cursor_shape(filename);
        if (!activated)
        {
            const auto& source = *activated.error;
            return Result<CursorShapeScope>::failure({
                "computer_use_v2", "set_cursor_shape", source.type, source.message,
                {{{"api", source.api}, {"category", source.category},
                  {"code", source.code}, {"native_operation", source.operation}}}, {}});
        }
        return Result<CursorShapeScope>::success(CursorShapeScope(*activated.value));
    }

    Result<CursorShapeScope> set_cursor_theme()
    {
        auto activated = detail::windows::apply_cursor_theme();
        if (!activated)
        {
            const auto& source = *activated.error;
            return Result<CursorShapeScope>::failure({
                "computer_use_v2", "set_cursor_theme", source.type, source.message,
                {{{"api", source.api}, {"category", source.category},
                  {"code", source.code}, {"native_operation", source.operation}}}, {}});
        }
        return Result<CursorShapeScope>::success(CursorShapeScope(*activated.value));
    }
}
