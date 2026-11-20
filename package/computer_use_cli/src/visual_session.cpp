#include "visual_session.h"

#include <chrono>
#include <fstream>
#include <string>
#include <thread>
#include <utility>

nlohmann::json VisualSession::failure(const char* operation, const char* message, DWORD code)
{
    return {{"source", "computer_use_v2"},
            {"operation", operation},
            {"type", "system_error"},
            {"message", message},
            {"data", nlohmann::json::array({{{"api", operation}, {"code", code}, {"category", "win32"}}})},
            {"causes", nlohmann::json::array()}};
}

std::filesystem::path VisualSession::module_directory()
{
    std::wstring value(MAX_PATH, L'\0');
    while (true)
    {
        const DWORD written = GetModuleFileNameW(nullptr, value.data(), static_cast<DWORD>(value.size()));
        if (!written || value.size() > 32768)
            return {};
        if (written < value.size())
        {
            value.resize(written);
            return std::filesystem::path(value).parent_path();
        }
        value.resize(value.size() * 2);
    }
}

std::wstring VisualSession::quote(std::wstring_view text)
{
    std::wstring output = L"\"";
    std::size_t backslashes = 0;
    for (auto ch : text)
    {
        if (ch == L'\\')
        {
            ++backslashes;
            continue;
        }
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

void VisualSession::cleanup_path(const std::filesystem::path& path) noexcept
{
    if (!path.empty())
        (void)DeleteFileW(path.c_str());
}

VisualSession::~VisualSession() { stop(); }

void VisualSession::stop() noexcept
{
    std::lock_guard lock(mutex_);
    active_ = false;
    if (process_)
    {
        // Ask the UI thread to close its hooks and windows normally.
        HANDLE signal = CreateFileW(stop_.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS,
                                    FILE_ATTRIBUTE_TEMPORARY, nullptr);
        if (signal != INVALID_HANDLE_VALUE)
            CloseHandle(signal);
        if (WaitForSingleObject(process_, 1500) != WAIT_OBJECT_0)
        {
            (void)TerminateProcess(process_, ERROR_CANCELLED);
            (void)WaitForSingleObject(process_, 1500);
        }
        CloseHandle(process_);
        process_ = nullptr;
    }
    cleanup_path(ready_);
    cleanup_path(stop_);
    cleanup_path(cancel_);
    cleanup_path(cursor_reset_);
    cleanup_path(log_);
    cursor_.reset();
}

bool VisualSession::exited_unexpectedly() const noexcept
{
    std::lock_guard lock(mutex_);
    return active_ && process_ && WaitForSingleObject(process_, 0) == WAIT_OBJECT_0;
}
