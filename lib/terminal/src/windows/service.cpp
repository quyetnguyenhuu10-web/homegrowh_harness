#include <terminal>
#include "../error.h"
#include <Windows.h>
#include <array>
#include <vector>
#include <limits>
namespace terminal
{
    namespace
    {
        struct handle
        {
            HANDLE value = nullptr;
            DWORD* close_error = nullptr;
            ~handle() { if (value && value != INVALID_HANDLE_VALUE && !CloseHandle(value) && close_error) *close_error = GetLastError(); }
        };
        std::wstring wide(std::string_view text)
        {
            if (text.empty()) return {};
            const int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), nullptr, 0);
            if (!size) throw ErrorException(detail::native_error("MultiByteToWideChar", GetLastError()));
            std::wstring result(size, L'\0');
            if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), result.data(), size))
                throw ErrorException(detail::native_error("MultiByteToWideChar", GetLastError()));
            return result;
        }
        std::wstring quote(std::wstring_view input)
        {
            std::wstring result = L"\"";
            std::size_t slashes = 0;
            for (const auto c : input) {
                if (c == L'\\') { ++slashes; continue; }
                result.append(slashes * (c == L'"' ? 2 : 1), L'\\'); slashes = 0;
                if (c == L'"') result.push_back(L'\\');
                result.push_back(c);
            }
            result.append(slashes * 2, L'\\'); result.push_back(L'"'); return result;
        }
        bool inside(const std::filesystem::path& root, const std::filesystem::path& file)
        {
            const auto a = root.wstring(), b = file.wstring();
            if (b.size() < a.size() || CompareStringOrdinal(a.data(), static_cast<int>(a.size()),
                b.data(), static_cast<int>(a.size()), TRUE) != CSTR_EQUAL) return false;
            return b.size() == a.size() || b[a.size()] == L'\\' || b[a.size()] == L'/';
        }
        class attributes
        {
            std::vector<std::uintptr_t> storage_;
            bool initialized_ = false;
        public:
            LPPROC_THREAD_ATTRIBUTE_LIST value = nullptr;
            attributes(HANDLE* handles, std::size_t count)
            {
                SIZE_T bytes = 0;
                const auto probed = InitializeProcThreadAttributeList(nullptr, 1, 0, &bytes);
                const auto code = GetLastError();
                if (probed || code != ERROR_INSUFFICIENT_BUFFER || !bytes)
                    throw ErrorException(detail::native_error("InitializeProcThreadAttributeList(size)", code));
                storage_.resize((bytes + sizeof(std::uintptr_t) - 1) / sizeof(std::uintptr_t));
                value = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage_.data());
                if (!InitializeProcThreadAttributeList(value, 1, 0, &bytes))
                    throw ErrorException(detail::native_error("InitializeProcThreadAttributeList", GetLastError()));
                initialized_ = true;
                if (!UpdateProcThreadAttribute(value, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, count * sizeof(HANDLE), nullptr, nullptr)) {
                    const auto failure = GetLastError(); DeleteProcThreadAttributeList(value); initialized_ = false;
                    throw ErrorException(detail::native_error("UpdateProcThreadAttribute(HandleList)", failure));
                }
            }
            ~attributes() { if (initialized_) DeleteProcThreadAttributeList(value); }
        };
    }
    std::uint32_t launch_service(const service_launch& request)
    {
        std::array<DWORD, 6> close_errors{};
        std::optional<Error> failure;
        DWORD pid = 0;
        const auto launch = [&] {
            const auto executable = std::filesystem::canonical(request.executable);
            const auto workspace = std::filesystem::canonical(request.workspace);
            if (inside(workspace, executable)) throw ErrorException(Error{"terminal", "launch_service", "validation_error",
                "Trusted service executable must be immutable and outside the workspace", {{{"path", executable.string()}}}, {}});
            handle pinned{CreateFileW(executable.c_str(), FILE_EXECUTE | FILE_READ_ATTRIBUTES, FILE_SHARE_READ,
                nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr), &close_errors[0]};
            if (pinned.value == INVALID_HANDLE_VALUE) throw ErrorException(detail::native_error("CreateFileW(trusted service)", GetLastError()));
            SECURITY_ATTRIBUTES inheritable{sizeof(inheritable), nullptr, TRUE};
            handle ready{CreateEventW(&inheritable, TRUE, FALSE, nullptr), &close_errors[1]};
            if (!ready.value) throw ErrorException(detail::native_error("CreateEventW(service ready)", GetLastError()));
            HANDLE read = nullptr, write = nullptr;
            if (!CreatePipe(&read, &write, &inheritable, 65536)) throw ErrorException(detail::native_error("CreatePipe(service diagnostics)", GetLastError()));
            handle diagnostic_read{read, &close_errors[2]}, diagnostic_write{write, &close_errors[3]};
            if (!SetHandleInformation(read, HANDLE_FLAG_INHERIT, 0)) throw ErrorException(detail::native_error("SetHandleInformation(service diagnostic)", GetLastError()));
            handle nul{CreateFileW(L"NUL", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                &inheritable, OPEN_EXISTING, 0, nullptr), &close_errors[4]};
            if (nul.value == INVALID_HANDLE_VALUE) throw ErrorException(detail::native_error("CreateFileW(NUL)", GetLastError()));
            std::wstring command = quote(executable.wstring()) + L" " + quote(wide(request.bootstrap)) + L" "
                + std::to_wstring(reinterpret_cast<std::uintptr_t>(ready.value));
            if (command.size() >= 32767) throw ErrorException(Error{"terminal", "launch_service", "validation_error",
                "Service bootstrap exceeds the Windows command line limit", {{{"characters", command.size()}}}, {}});
            std::vector<wchar_t> buffer(command.begin(), command.end()); buffer.push_back(L'\0');
            HANDLE handles[]{ready.value, write, nul.value};
            attributes attributes(handles, std::size(handles));
            STARTUPINFOEXW startup{}; startup.StartupInfo.cb = sizeof(startup);
            startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            startup.StartupInfo.hStdInput = nul.value; startup.StartupInfo.hStdOutput = nul.value; startup.StartupInfo.hStdError = write;
            startup.lpAttributeList = attributes.value;
            BOOL in_job = FALSE;
            if (!IsProcessInJob(GetCurrentProcess(), nullptr, &in_job)) throw ErrorException(detail::native_error("IsProcessInJob(service)", GetLastError()));
            PROCESS_INFORMATION process{};
            if (!CreateProcessW(executable.c_str(), buffer.data(), nullptr, nullptr, TRUE,
                CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | EXTENDED_STARTUPINFO_PRESENT | (in_job ? CREATE_BREAKAWAY_FROM_JOB : 0),
                nullptr, workspace.c_str(), &startup.StartupInfo, &process))
                throw ErrorException(detail::native_error("CreateProcessW(trusted service)", GetLastError()));
            handle owner{process.hProcess, &close_errors[5]}, thread{process.hThread, &close_errors[5]};
            pid = process.dwProcessId;
            // The parent owns only startup supervision. It never terminates the service.
            if (!CloseHandle(diagnostic_write.value)) throw ErrorException(detail::native_error("CloseHandle(service diagnostic writer)", GetLastError()));
            diagnostic_write.value = nullptr;
            const HANDLE signals[]{ready.value, owner.value};
            const auto waited = WaitForMultipleObjects(2, signals, FALSE, request.startup_timeout_ms);
            if (waited == WAIT_OBJECT_0) return;
            auto error = detail::native_error("WaitForMultipleObjects(service startup)",
                waited == WAIT_FAILED ? GetLastError() : waited, waited == WAIT_FAILED ? "win32" : "wait_status");
            error.data.push_back({{"process_id", pid}, {"process_may_be_running", waited != WAIT_OBJECT_0 + 1}});
            if (waited == WAIT_OBJECT_0 + 1) {
                std::string diagnostic; std::array<char, 4096> chunk{}; DWORD count = 0;
                while (ReadFile(read, chunk.data(), static_cast<DWORD>(chunk.size()), &count, nullptr) && count) diagnostic.append(chunk.data(), count);
                const auto code = GetLastError();
                if (code != ERROR_BROKEN_PIPE && code != ERROR_SUCCESS) error.causes.push_back(detail::native_error("ReadFile(service diagnostic)", code));
                const auto packet = nlohmann::json::parse(diagnostic, nullptr, false);
                if (packet.is_object()) {
                    try { error.causes.push_back(packet.get<Error>()); }
                    catch (const std::exception& decode) { error.causes.push_back(detail::capture("decode_service_diagnostic", decode)); }
                } else error.data.push_back({{"stderr", std::move(diagnostic)}});
            }
            throw ErrorException(std::move(error));
        };
        try { launch(); } catch (const std::exception& error) { failure = detail::capture("launch_service", error); }
        for (unsigned i = 0; i < close_errors.size(); ++i) if (close_errors[i]) {
            auto cleanup = detail::native_error("CloseHandle(service)", close_errors[i]);
            cleanup.data.push_back({{"resource_index", i}});
            if (failure) failure->causes.push_back(std::move(cleanup)); else failure = std::move(cleanup);
        }
        if (failure) throw ErrorException(std::move(*failure));
        return pid;
    }
    std::uint32_t signal_service_ready(std::uint64_t inherited_event)
    {
        const auto event = reinterpret_cast<HANDLE>(static_cast<std::uintptr_t>(inherited_event));
        std::optional<Error> failure;
        if (!SetEvent(event)) failure = detail::native_error("SetEvent(service ready)", GetLastError());
        if (!CloseHandle(event)) {
            auto error = detail::native_error("CloseHandle(inherited ready)", GetLastError());
            if (failure) failure->causes.push_back(std::move(error)); else failure = std::move(error);
        }
        if (failure) throw ErrorException(std::move(*failure));
        return GetCurrentProcessId();
    }
}
