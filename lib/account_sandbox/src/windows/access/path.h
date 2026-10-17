#pragma once
#include <Windows.h>
#include <filesystem>
#include <vector>

namespace account_sandbox::detail
{
    enum class inspection_scope { components, object_only };
    // The path leaf owns its pins; it never borrows another leaf's RAII type.
    class path_anchor final
    {
        HANDLE value_ = nullptr;
    public:
        explicit path_anchor(HANDLE value) noexcept : value_(value) {}
        ~path_anchor() noexcept;
        path_anchor(const path_anchor&) = delete;
        path_anchor& operator=(const path_anchor&) = delete;
        path_anchor(path_anchor&& other) noexcept;
        path_anchor& operator=(path_anchor&& other) noexcept;
        [[nodiscard]] HANDLE get() const noexcept { return value_; }
        [[nodiscard]] explicit operator bool() const noexcept
        { return value_ != nullptr && value_ != INVALID_HANDLE_VALUE; }
    };
    // Pin every existing component while security policy is prepared/used.
    // Reparse targets are inspected without following the final component.
    class inspected_path final
    {
        std::vector<path_anchor> anchors_;
    public:
        std::filesystem::path canonical;
        inspected_path(const std::filesystem::path&, bool directory,
            inspection_scope scope = inspection_scope::components);
    };
}
