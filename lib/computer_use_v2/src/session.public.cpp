#include <computer_use_v2>
#include "session_state.h"

#include <Windows.h>
#include <TlHelp32.h>

#include <array>
#include <atomic>
#include <cstdint>
#include <string>
#include <string_view>
#include <utility>

namespace computer_use_v2
{
    namespace
    {
        std::atomic<bool> resident_mode{false};
        std::atomic<bool> resident_active{false};
        constexpr char active_marker[] = "HH_COMPUTER_USE_V2_ACTIVE_1";

        struct Handle final
        {
            HANDLE value = INVALID_HANDLE_VALUE;
            explicit Handle(HANDLE handle = INVALID_HANDLE_VALUE) : value(handle) {}
            ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
            Handle(const Handle&) = delete;
            Handle& operator=(const Handle&) = delete;
            bool valid() const { return value && value != INVALID_HANDLE_VALUE; }
        };

        Error failure(std::string_view operation, std::string message, DWORD code)
        {
            return {"computer_use_v2", std::string(operation), "system_error",
                std::move(message), {{{"api", "session_state"}, {"code", code},
                    {"category", "win32"}}}, {}};
        }

        Result<std::wstring> state_path(std::string_view operation)
        {
            Handle snapshot(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
            if (!snapshot.valid()) return Result<std::wstring>::failure(failure(operation,
                "Cannot inspect Computer Use owner process", GetLastError()));
            PROCESSENTRY32W entry{};
            entry.dwSize = sizeof(entry);
            const DWORD self = GetCurrentProcessId();
            DWORD parent = 0;
            if (Process32FirstW(snapshot.value, &entry))
            {
                do
                {
                    if (entry.th32ProcessID == self) { parent = entry.th32ParentProcessID; break; }
                } while (Process32NextW(snapshot.value, &entry));
            }
            if (!parent) return Result<std::wstring>::failure(failure(operation,
                "Cannot identify Computer Use owner process", ERROR_NOT_FOUND));

            Handle owner(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, parent));
            if (!owner.valid()) return Result<std::wstring>::failure(failure(operation,
                "Cannot open Computer Use owner process", GetLastError()));
            if (WaitForSingleObject(owner.value, 0) != WAIT_TIMEOUT)
                return Result<std::wstring>::failure(failure(operation,
                    "Computer Use owner process is no longer running", ERROR_PROCESS_ABORTED));
            FILETIME creation{}, exit{}, kernel{}, user{};
            if (!GetProcessTimes(owner.value, &creation, &exit, &kernel, &user))
                return Result<std::wstring>::failure(failure(operation,
                    "Cannot read Computer Use owner creation time", GetLastError()));

            std::array<wchar_t, MAX_PATH + 2> temporary{};
            const DWORD count = GetTempPathW(static_cast<DWORD>(temporary.size()), temporary.data());
            if (!count || count >= temporary.size()) return Result<std::wstring>::failure(failure(operation,
                "Cannot resolve Computer Use session directory", GetLastError()));
            return Result<std::wstring>::success(std::wstring(temporary.data(), count)
                + L"homegrowth_computer_use_v2_" + std::to_wstring(parent)
                + L"_" + std::to_wstring(creation.dwHighDateTime)
                + L"_" + std::to_wstring(creation.dwLowDateTime) + L".state");
        }

        Result<bool> active(std::string_view operation)
        {
            auto path = state_path(operation);
            if (!path) return Result<bool>::failure(std::move(*path.error));
            Handle file(CreateFileW(path.value->c_str(), GENERIC_READ,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL, nullptr));
            if (!file.valid())
            {
                const DWORD code = GetLastError();
                if (code == ERROR_FILE_NOT_FOUND || code == ERROR_PATH_NOT_FOUND)
                    return Result<bool>::success(false);
                return Result<bool>::failure(failure(operation,
                    "Cannot inspect Computer Use registration", code));
            }
            std::array<char, sizeof(active_marker)> bytes{};
            DWORD read = 0;
            if (!ReadFile(file.value, bytes.data(), static_cast<DWORD>(bytes.size()), &read, nullptr))
                return Result<bool>::failure(failure(operation,
                    "Cannot read Computer Use registration", GetLastError()));
            const bool is_active = read == sizeof(active_marker) - 1
                && std::string_view(bytes.data(), read) == active_marker;
            return Result<bool>::success(is_active);
        }
    }

    Result<nlohmann::json> register_session()
    {
        if (resident_mode.load())
        {
            resident_active.store(true);
            return Result<nlohmann::json>::success({{"active", true}});
        }
        auto path = state_path("register_session");
        if (!path) return Result<nlohmann::json>::failure(std::move(*path.error));
        Handle file(CreateFileW(path.value->c_str(), GENERIC_WRITE, FILE_SHARE_READ,
            nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_TEMPORARY | FILE_ATTRIBUTE_HIDDEN, nullptr));
        if (!file.valid()) return Result<nlohmann::json>::failure(failure("register_session",
            "Cannot register Computer Use session", GetLastError()));
        DWORD written = 0;
        if (!WriteFile(file.value, active_marker, sizeof(active_marker) - 1, &written, nullptr)
            || written != sizeof(active_marker) - 1)
            return Result<nlohmann::json>::failure(failure("register_session",
                "Cannot write Computer Use registration", GetLastError()));
        return Result<nlohmann::json>::success({{"active", true}});
    }

    Result<nlohmann::json> cancel_session()
    {
        if (resident_mode.load())
        {
            resident_active.store(false);
            return Result<nlohmann::json>::success({{"active", false}});
        }
        auto path = state_path("cancel_session");
        if (!path) return Result<nlohmann::json>::failure(std::move(*path.error));
        if (!DeleteFileW(path.value->c_str()) && GetLastError() != ERROR_FILE_NOT_FOUND)
            return Result<nlohmann::json>::failure(failure("cancel_session",
                "Cannot cancel Computer Use registration", GetLastError()));
        return Result<nlohmann::json>::success({{"active", false}});
    }

    namespace detail
    {
        void enter_resident_session_mode()
        {
            resident_active.store(false);
            resident_mode.store(true);
        }

        OperationResult require_active_session(std::string_view operation)
        {
            auto status = resident_mode.load()
                ? Result<bool>::success(resident_active.load())
                : active(operation);
            if (!status) return OperationResult::failure(std::move(*status.error));
            if (!*status.value) return OperationResult::failure({"computer_use_v2",
                std::string(operation), "session_inactive",
                "Computer Use session is inactive; call ComputerRegisterSession first", {}, {}});
            return OperationResult::success(std::monostate{});
        }
    }
}
