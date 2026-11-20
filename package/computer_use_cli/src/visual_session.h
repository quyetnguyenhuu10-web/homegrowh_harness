#pragma once

#include <Windows.h>
#include <computer_use_v2>
#include <nlohmann/json.hpp>

#include <filesystem>
#include <chrono>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>

// Resident-only session presentation, using the SAME WinForms renderer as
// tests/cursor_preview_win/preview_60s.ps1. It does not own the Session nor
// issue mouse/keyboard actions; it is a managed process child.
class VisualSession final
{
  public:
    VisualSession() = default;
    ~VisualSession();
    VisualSession(const VisualSession&) = delete;
    VisualSession& operator=(const VisualSession&) = delete;

    std::optional<nlohmann::json> start();
    void stop() noexcept;
    // Called by the resident's watchdog. Only an explicit cursor-scheme reset
    // asks for a refresh; model think-time never modifies the system cursor.
    [[nodiscard]] std::optional<nlohmann::json> refresh_cursor_if_requested();
    [[nodiscard]] bool exited_unexpectedly() const noexcept;

  private:
    static nlohmann::json failure(const char* operation, const char* message, DWORD code);
    static std::filesystem::path module_directory();
    static std::wstring quote(std::wstring_view text);
    static void cleanup_path(const std::filesystem::path& path) noexcept;
    mutable std::mutex mutex_;
    HANDLE process_ = nullptr;
    bool active_ = false;
    std::optional<computer_use_v2::CursorShapeScope> cursor_;
    std::filesystem::path ready_;
    std::filesystem::path stop_;
    std::filesystem::path cancel_;
    std::filesystem::path cursor_reset_;
    std::filesystem::path log_;
};
