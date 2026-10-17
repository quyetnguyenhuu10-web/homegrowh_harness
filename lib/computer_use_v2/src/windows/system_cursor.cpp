#include "system_cursor.h"

#ifndef OEMRESOURCE
#define OEMRESOURCE
#endif
#include <Windows.h>

#include <array>
#include <filesystem>
#include <string>
#include <string_view>
#include <utility>

namespace computer_use_v2::detail::windows
{
    namespace
    {
        constexpr wchar_t mutex_name[] = L"Local\\HomegrowhHarnessComputerUseV2Cursor";
        constexpr DWORD lease_wait_ms = 10000;

        // Force the pointing-hand artwork regardless of the application's
        // current cursor class (text box, hyperlink, resize area, etc.).
        constexpr std::array<DWORD, 13> cursor_roles{
            OCR_NORMAL, OCR_HAND, OCR_IBEAM, OCR_CROSS,
            OCR_WAIT, OCR_APPSTARTING, OCR_NO, OCR_SIZEALL,
            OCR_SIZENS, OCR_SIZEWE, OCR_SIZENESW, OCR_SIZENWSE, OCR_UP,
        };
        struct CursorAsset
        {
            DWORD role;
            const wchar_t* file;
        };
        // These are the exact role-to-asset mappings from
        // tests/cursor_preview_win/preview_60s.ps1, not a single pointer
        // copied onto every Win32 cursor role.
        constexpr std::array<CursorAsset, 14> bibata_extra_large{{
            {OCR_NORMAL, L"Pointer.cur"},
            {OCR_IBEAM, L"Text.cur"},
            {OCR_WAIT, L"Busy.ani"},
            {OCR_CROSS, L"Cross.cur"},
            {OCR_UP, L"Alternate.cur"},
            {OCR_SIZENWSE, L"Dgn1.cur"},
            {OCR_SIZENESW, L"Dgn2.cur"},
            {OCR_SIZEWE, L"Horz.cur"},
            {OCR_SIZENS, L"Vert.cur"},
            {OCR_SIZEALL, L"Move.cur"},
            {OCR_NO, L"Unavailable.cur"},
            {OCR_HAND, L"Link.cur"},
            {OCR_APPSTARTING, L"Work.ani"},
            {32651, L"Help.cur"}, // OCR_HELP, not defined by all Windows SDKs
        }};

        NativeError error(const char* operation, const char* api,
            DWORD code, const char* message)
        {
            return {operation, "system_error", message, api, "win32", code};
        }

        std::filesystem::path cursor_path(std::wstring_view filename)
        {
            std::wstring module(MAX_PATH, L'\0');
            for (;;)
            {
                SetLastError(ERROR_SUCCESS);
                const DWORD copied = GetModuleFileNameW(nullptr, module.data(),
                    static_cast<DWORD>(module.size()));
                if (!copied) return {};
                if (copied < module.size())
                {
                    module.resize(copied);
                    return std::filesystem::path(module).parent_path() / L"cursors" /
                        std::wstring(filename);
                }
                if (module.size() >= 32768) return {};
                module.resize(module.size() * 2);
            }
        }

        void reset_system_cursors() noexcept
        {
            (void)SystemParametersInfoW(SPI_SETCURSORS, 0, nullptr, SPIF_SENDCHANGE);
        }

        NativeOperationResult install_theme_roles(const char* operation)
        {
            const auto base = cursor_path(L"Bibata-Modern-Ice-Extra-Large-Windows");
            if (base.empty() || !std::filesystem::is_directory(base))
                return NativeOperationResult::failure(error(operation,
                    "GetModuleFileNameW", ERROR_PATH_NOT_FOUND,
                    "Bibata Extra Large cursor assets are missing from executable/cursors"));

            for (const auto& role : bibata_extra_large)
            {
                SetLastError(ERROR_SUCCESS);
                const auto file = base / role.file;
                HCURSOR handle = LoadCursorFromFileW(file.c_str());
                if (!handle)
                    return NativeOperationResult::failure(error(operation,
                        "LoadCursorFromFileW", GetLastError(),
                        "Cannot load a Bibata Extra Large cursor .cur/.ani file"));
                SetLastError(ERROR_SUCCESS);
                if (!SetSystemCursor(handle, role.role))
                {
                    const auto code = GetLastError();
                    (void)DestroyCursor(handle);
                    return NativeOperationResult::failure(error(operation,
                        "SetSystemCursor", code, "Cannot install Bibata Extra Large cursor role"));
                }
            }
            return NativeOperationResult::success(std::monostate{});
        }
    }

    NativeResult<std::uintptr_t> apply_cursor_theme()
    {
        // The cursor roles belong to the entire Windows user session. Hold
        // the same named mutex that set_cursor_shape uses until the RAII
        // scope restores the original scheme. A second Computer Use Session
        // cannot overlap a different cursor installation.
        SetLastError(ERROR_SUCCESS);
        const HANDLE mutex = CreateMutexW(nullptr, FALSE, mutex_name);
        if (!mutex)
            return NativeResult<std::uintptr_t>::failure(error("apply_cursor_theme",
                "CreateMutexW", GetLastError(), "Cannot create cursor theme lease"));
        const DWORD acquired = WaitForSingleObject(mutex, lease_wait_ms);
        if (acquired != WAIT_OBJECT_0 && acquired != WAIT_ABANDONED)
        {
            const auto code = acquired == WAIT_FAILED ? GetLastError() : WAIT_TIMEOUT;
            CloseHandle(mutex);
            return NativeResult<std::uintptr_t>::failure(error("apply_cursor_theme",
                "WaitForSingleObject", code, "Cannot acquire exclusive cursor theme lease"));
        }
        if (acquired == WAIT_ABANDONED) reset_system_cursors();

        auto installed = install_theme_roles("apply_cursor_theme");
        if (!installed)
        {
            reset_system_cursors();
            (void)ReleaseMutex(mutex);
            CloseHandle(mutex);
            return NativeResult<std::uintptr_t>::failure(std::move(*installed.error));
        }
        return NativeResult<std::uintptr_t>::success(
            reinterpret_cast<std::uintptr_t>(mutex));
    }

    NativeOperationResult refresh_cursor_theme(std::uintptr_t lease)
    {
        if (!lease)
            return NativeOperationResult::failure({
                "refresh_cursor_theme", "validation_error",
                "Cannot refresh without an active cursor theme lease",
                "lease", "validation", 0});
        // The existing RAII lease owns the named mutex. This operation only
        // repairs a scheme reset by Windows; it must NOT re-acquire the mutex
        // from a different watcher thread (Win32 mutexes are thread-owned).
        return install_theme_roles("refresh_cursor_theme");
    }

    NativeResult<std::uintptr_t> apply_cursor_shape(std::wstring_view filename)
    {
        if (filename.empty() || filename.size() > 240 ||
            filename == L"." || filename == L".." ||
            filename.find_first_of(L"/\\") != std::wstring_view::npos)
            return NativeResult<std::uintptr_t>::failure({
                "apply_cursor_shape", "validation_error",
                "Cursor filename must be a .cur/.ani file name without directories",
                "filename", "validation", 0});
        const auto extension = std::filesystem::path(std::wstring(filename)).extension().wstring();
        if (_wcsicmp(extension.c_str(), L".cur") != 0 &&
            _wcsicmp(extension.c_str(), L".ani") != 0)
            return NativeResult<std::uintptr_t>::failure({
                "apply_cursor_shape", "validation_error",
                "Only Windows .cur and .ani cursor files are supported",
                "filename", "validation", 0});

        const auto path = cursor_path(filename);
        if (path.empty())
            return NativeResult<std::uintptr_t>::failure(error(
                "apply_cursor_shape", "GetModuleFileNameW", GetLastError(),
                "Cannot resolve the executable directory for the cursor asset"));

        // LoadCursorFromFileW supports both Windows .cur and .ani formats.
        SetLastError(ERROR_SUCCESS);
        HCURSOR artwork = LoadCursorFromFileW(path.c_str());
        if (!artwork)
            return NativeResult<std::uintptr_t>::failure(error(
                "apply_cursor_shape", "LoadCursorFromFileW", GetLastError(),
                "Cannot load the cursor from the executable's cursors directory"));

        SetLastError(ERROR_SUCCESS);
        HANDLE mutex = CreateMutexW(nullptr, FALSE, mutex_name);
        if (!mutex)
        {
            const DWORD code = GetLastError();
            (void)DestroyCursor(artwork);
            return NativeResult<std::uintptr_t>::failure(error(
                "apply_cursor_shape", "CreateMutexW", code,
                "Cannot create global cursor-style lease"));
        }

        const DWORD acquired = WaitForSingleObject(mutex, lease_wait_ms);
        if (acquired != WAIT_OBJECT_0 && acquired != WAIT_ABANDONED)
        {
            const DWORD code = acquired == WAIT_FAILED ? GetLastError() : WAIT_TIMEOUT;
            CloseHandle(mutex);
            (void)DestroyCursor(artwork);
            return NativeResult<std::uintptr_t>::failure(error(
                "apply_cursor_shape", "WaitForSingleObject", code,
                "Cannot acquire the cursor-style lease"));
        }

        // A previous tool process may have crashed while holding the lease.
        // Reinitialize cursors before replacing them again in that case.
        if (acquired == WAIT_ABANDONED) reset_system_cursors();

        for (const auto role : cursor_roles)
        {
            // SetSystemCursor takes ownership of and destroys the passed HCURSOR.
            HCURSOR copy = static_cast<HCURSOR>(CopyIcon(artwork));
            if (!copy)
            {
                const DWORD code = GetLastError();
                reset_system_cursors();
                ReleaseMutex(mutex);
                CloseHandle(mutex);
                (void)DestroyCursor(artwork);
                return NativeResult<std::uintptr_t>::failure(error(
                    "apply_cursor_shape", "CopyIcon", code,
                    "Cannot copy Bibata cursor for a Windows cursor role"));
            }
            SetLastError(ERROR_SUCCESS);
            if (!SetSystemCursor(copy, role))
            {
                const DWORD code = GetLastError();
                (void)DestroyCursor(copy);
                reset_system_cursors();
                ReleaseMutex(mutex);
                CloseHandle(mutex);
                (void)DestroyCursor(artwork);
                return NativeResult<std::uintptr_t>::failure(error(
                    "apply_cursor_shape", "SetSystemCursor", code,
                    "Cannot apply Bibata cursor to Windows cursor role"));
            }
        }
        (void)DestroyCursor(artwork);
        return NativeResult<std::uintptr_t>::success(
            reinterpret_cast<std::uintptr_t>(mutex));
    }

    void restore_system_cursor(std::uintptr_t lease) noexcept
    {
        if (!lease) return;
        const HANDLE mutex = reinterpret_cast<HANDLE>(lease);
        reset_system_cursors();
        (void)ReleaseMutex(mutex);
        (void)CloseHandle(mutex);
    }
}
