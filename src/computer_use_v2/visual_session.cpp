#include "visual_session.h"

#include <chrono>
#include <fstream>
#include <string>
#include <thread>
#include <utility>

namespace
{
    nlohmann::json failure(const char* operation, const char* message, DWORD code)
    {
        return {{"source", "computer_use_v2"}, {"operation", operation},
            {"type", "system_error"}, {"message", message},
            {"data", nlohmann::json::array({{{"api", operation}, {"code", code},
                {"category", "win32"}}})}, {"causes", nlohmann::json::array()}};
    }

    std::filesystem::path module_directory()
    {
        std::wstring value(MAX_PATH, L'\0');
        while (true)
        {
            const DWORD written = GetModuleFileNameW(nullptr, value.data(),
                static_cast<DWORD>(value.size()));
            if (!written || value.size() > 32768) return {};
            if (written < value.size())
            {
                value.resize(written);
                return std::filesystem::path(value).parent_path();
            }
            value.resize(value.size() * 2);
        }
    }

    std::wstring quote(std::wstring_view text)
    {
        std::wstring output = L"\"";
        std::size_t backslashes = 0;
        for (auto ch : text)
        {
            if (ch == L'\\') { ++backslashes; continue; }
            if (ch == L'"')
            {
                output.append(backslashes * 2 + 1, L'\\');
                output.push_back(ch);
            }
            else
            {
                output.append(backslashes, L'\\');
                output.push_back(ch);
            }
            backslashes = 0;
        }
        output.append(backslashes * 2, L'\\');
        return output + L'"';
    }

    void cleanup_path(const std::filesystem::path& path) noexcept
    {
        if (!path.empty()) (void)DeleteFileW(path.c_str());
    }

}

VisualSession::~VisualSession() { stop(); }

std::optional<nlohmann::json> VisualSession::start()
{
    std::lock_guard lock(mutex_);
    if (active_ && process_ && WaitForSingleObject(process_, 0) == WAIT_TIMEOUT)
        return std::nullopt;
    // No replacement of an unresponsive overlay: fail instead of leaving
    // multiple global hooks / duplicated edge indicators on the desktop.
    if (active_) return failure("start_visual_session",
        "Previous Computer Use overlay exited unexpectedly", ERROR_PROCESS_ABORTED);

    const auto directory = module_directory();
    if (directory.empty())
        return failure("GetModuleFileNameW", "Cannot locate the Computer Use executable", GetLastError());
    const auto executable = directory / L"computer_use_overlay" / L"RippleOverlay.exe";
    if (GetFileAttributesW(executable.c_str()) == INVALID_FILE_ATTRIBUTES)
        return failure("start_visual_session", "Computer Use overlay executable is missing", ERROR_FILE_NOT_FOUND);

    // The RAII lease owns the complete Extra Large .cur/.ani scheme for this
    // Computer Use registration. Every ordinary teardown/registration failure
    // returns the user's configured Windows cursor scheme.
    auto theme = computer_use_v2::set_cursor_theme();
    if (!theme)
        return nlohmann::json(*theme.error);
    cursor_.emplace(std::move(*theme.value));
    wchar_t temp[MAX_PATH + 2]{};
    const DWORD size = GetTempPathW(MAX_PATH + 2, temp);
    if (!size || size >= MAX_PATH + 2)
    {
        cursor_.reset();
        return failure("GetTempPathW", "Cannot locate overlay control directory", GetLastError());
    }
    const auto prefix = std::filesystem::path(temp) /
        (L"hh-computer-use-ui-" + std::to_wstring(GetCurrentProcessId())
        + L"-" + std::to_wstring(GetTickCount64()));
    ready_ = prefix.wstring() + L".ready";
    stop_ = prefix.wstring() + L".stop";
    cancel_ = prefix.wstring() + L".cancel";
    cursor_reset_ = prefix.wstring() + L".cursor-reset";
    log_ = prefix.wstring() + L".log";
    cleanup_path(ready_); cleanup_path(stop_); cleanup_path(cancel_);
    cleanup_path(cursor_reset_); cleanup_path(log_);

    std::wstring command = quote(executable.wstring()) +
        L" --resident --owner-pid " + std::to_wstring(GetCurrentProcessId()) +
        L" --ready-file " + quote(ready_.wstring()) +
        L" --stop-file " + quote(stop_.wstring()) +
        L" --cancel-file " + quote(cancel_.wstring());
    command += L" --cursor-reset-file " + quote(cursor_reset_.wstring());
    command += L" --log-file " + quote(log_.wstring());
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    PROCESS_INFORMATION info{};
    if (!CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, FALSE,
        CREATE_NO_WINDOW, nullptr, directory.c_str(), &startup, &info))
    {
        const auto code = GetLastError();
        cursor_.reset();
        return failure("CreateProcessW(overlay)", "Could not start Computer Use graphical overlay", code);
    }
    CloseHandle(info.hThread);
    process_ = info.hProcess;
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(8);
    while (std::chrono::steady_clock::now() < deadline)
    {
        if (GetFileAttributesW(ready_.c_str()) != INVALID_FILE_ATTRIBUTES)
        {
            active_ = true;
            return std::nullopt;
        }
        if (WaitForSingleObject(process_, 0) != WAIT_TIMEOUT) break;
        std::this_thread::sleep_for(std::chrono::milliseconds(40));
    }
    (void)TerminateProcess(process_, ERROR_CANCELLED);
    (void)WaitForSingleObject(process_, 2000);
    CloseHandle(process_);
    process_ = nullptr;
    cleanup_path(ready_); cleanup_path(stop_); cleanup_path(cancel_);
    cleanup_path(cursor_reset_); cleanup_path(log_);
    cursor_.reset();
    return failure("start_visual_session", "Computer Use overlay did not become ready", WAIT_TIMEOUT);
}

void VisualSession::stop() noexcept
{
    std::lock_guard lock(mutex_);
    active_ = false;
    if (process_)
    {
        // Ask the UI thread to close its hooks and windows normally.
        HANDLE signal = CreateFileW(stop_.c_str(), GENERIC_WRITE, 0, nullptr,
            CREATE_ALWAYS, FILE_ATTRIBUTE_TEMPORARY, nullptr);
        if (signal != INVALID_HANDLE_VALUE) CloseHandle(signal);
        if (WaitForSingleObject(process_, 1500) != WAIT_OBJECT_0)
        {
            (void)TerminateProcess(process_, ERROR_CANCELLED);
            (void)WaitForSingleObject(process_, 1500);
        }
        CloseHandle(process_);
        process_ = nullptr;
    }
    cleanup_path(ready_); cleanup_path(stop_); cleanup_path(cancel_);
    cleanup_path(cursor_reset_); cleanup_path(log_);
    cursor_.reset();
}

std::optional<nlohmann::json> VisualSession::refresh_cursor_if_requested()
{
    std::lock_guard lock(mutex_);
    if (!active_ || !cursor_ || cursor_reset_.empty())
        return std::nullopt;
    const bool signalled = GetFileAttributesW(cursor_reset_.c_str()) != INVALID_FILE_ATTRIBUTES;
    // Do not periodically call SetSystemCursor for 14 roles. Applying the
    // theme repeatedly during an active gesture can make its artwork blink.
    // Testing the *currently displayed* cursor for monochrome is not proof
    // that Windows reset the global scheme (applications can set their own
    // per-window cursors). Only an explicit scheme-reset notification repairs.
    if (!signalled) return std::nullopt;
    cleanup_path(cursor_reset_);
    auto refreshed = cursor_->refresh_theme();
    if (!refreshed) return nlohmann::json(*refreshed.error);
    std::ofstream log(log_, std::ios::app);
    if (log)
        log << "CURSOR_SCHEME_REAPPLIED reason=setting_change\n";
    return std::nullopt;
}

bool VisualSession::exited_unexpectedly() const noexcept
{
    std::lock_guard lock(mutex_);
    return active_ && process_ && WaitForSingleObject(process_, 0) == WAIT_OBJECT_0;
}
