#ifndef NOMINMAX
#define NOMINMAX
#endif
#include "../terminal_pty.h"

#include <Windows.h>

#include <array>
#include <algorithm>
#include <atomic>
#include <climits>
#include <limits>
#include <utility>
#include <stdexcept>
#include <string>
#include <system_error>
#include <thread>

namespace terminal
{
    namespace
    {
        [[noreturn]] void winerror(const char* operation)
        {
            throw std::system_error(static_cast<int>(GetLastError()), std::system_category(), operation);
        }
        void checked(HRESULT result, const char* operation)
        {
            if (FAILED(result))
                throw std::system_error(static_cast<int>(result), std::system_category(), operation);
        }
        class handle final
        {
        public:
            HANDLE value = nullptr;
            handle() = default;
            explicit handle(HANDLE raw) : value(raw) {}
            ~handle() { reset(); }
            handle(const handle&) = delete;
            handle& operator=(const handle&) = delete;
            handle(handle&& source) noexcept : value(std::exchange(source.value, nullptr)) {}
            handle& operator=(handle&& source) noexcept
            {
                if (this != &source) { reset(); value = std::exchange(source.value, nullptr); }
                return *this;
            }
            void reset()
            {
                if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value);
                value = nullptr;
            }
        };
        std::wstring wide(std::string_view input)
        {
            if (input.empty()) return {};
            if (input.size() > INT_MAX) throw std::invalid_argument("terminal argument exceeds UTF8 limits");
            const int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
                input.data(), static_cast<int>(input.size()), nullptr, 0);
            if (size <= 0) winerror("MultiByteToWideChar(terminal)");
            std::wstring result(size, L'\0');
            if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
                input.data(), static_cast<int>(input.size()), result.data(), size)) winerror("MultiByteToWideChar(terminal)");
            return result;
        }
        std::wstring quote(std::wstring_view input)
        {
            if (!input.empty() && input.find_first_of(L" \t\n\v\"") == std::wstring_view::npos)
                return std::wstring(input);
            std::wstring result = L"\"";
            std::size_t slash = 0;
            for (wchar_t c : input)
            {
                if (c == L'\\') { ++slash; continue; }
                result.append(slash * (c == L'"' ? 2 : 1), L'\\');
                slash = 0;
                if (c == L'"') result += L"\\\"";
                else result.push_back(c);
            }
            result.append(slash * 2, L'\\');
            return result + L'"';
        }
        std::wstring command_line(const launch& config)
        {
            std::wstring result = quote(config.executable.wstring());
            for (const auto& argument : config.arguments)
                result += L" " + quote(wide(argument));
            return result;
        }
        class attribute_list final
        {
        public:
            explicit attribute_list(HPCON console)
            {
                SIZE_T size = 0;
                InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
                storage_.resize(size);
                list_ = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage_.data());
                if (!InitializeProcThreadAttributeList(list_, 1, 0, &size)) winerror("InitializeProcThreadAttributeList(ConPTY)");
                initialized_ = true;
                if (!UpdateProcThreadAttribute(list_, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                    console, sizeof(console), nullptr, nullptr)) winerror("UpdateProcThreadAttribute(ConPTY)");
            }
            ~attribute_list() { if (initialized_) DeleteProcThreadAttributeList(list_); }
            LPPROC_THREAD_ATTRIBUTE_LIST get() const noexcept { return list_; }
        private:
            std::vector<unsigned char> storage_;
            LPPROC_THREAD_ATTRIBUTE_LIST list_ = nullptr;
            bool initialized_ = false;
        };
    }

    struct pty::impl
    {
        handle input;
        handle output;
        handle process;
        HPCON console = nullptr;
        std::thread reader;
        std::atomic<bool> closed = false;

        ~impl()
        {
            // No forced process termination. Closing the pseudoconsole is
            // equivalent to disconnecting the terminal, only on explicit close.
            input.reset();
            if (console) { ClosePseudoConsole(console); console = nullptr; }
            if (reader.joinable())
            {
                CancelSynchronousIo(reader.native_handle());
                reader.join();
            }
            output.reset();
        }
    };

    pty::pty(std::unique_ptr<impl> owner) : impl_(std::move(owner)) {}
    pty::~pty() = default;

    std::unique_ptr<pty> pty::open(const launch& config)
    {
        if (config.columns < 1 || config.columns > 32767 || config.rows < 1 || config.rows > 32767)
            throw std::invalid_argument("terminal dimensions must be between 1 and 32767");
        auto state = std::make_unique<impl>();
        HANDLE input_read = nullptr, input_write = nullptr;
        if (!CreatePipe(&input_read, &input_write, nullptr, 0)) winerror("CreatePipe(ConPTY stdin)");
        handle pc_input(input_read);
        state->input = handle(input_write);

        HANDLE output_read = nullptr, output_write = nullptr;
        if (!CreatePipe(&output_read, &output_write, nullptr, 0)) winerror("CreatePipe(ConPTY stdout)");
        state->output = handle(output_read);
        handle pc_output(output_write);
        checked(CreatePseudoConsole({static_cast<SHORT>(config.columns), static_cast<SHORT>(config.rows)},
            pc_input.value, pc_output.value, 0, &state->console), "CreatePseudoConsole");

        // ConPTY can emit output while CreateProcessW is attaching its client.
        // Drain concurrently before launching: a full synchronous stdout pipe
        // would otherwise block console initialization itself.
        auto terminal = std::make_unique<pty>(std::move(state));
        auto* instance = terminal.get();
        instance->impl_->reader = std::thread([instance]
        {
            std::array<char, 16384> buffer{};
            while (true)
            {
                DWORD received = 0;
                if (!ReadFile(instance->impl_->output.value, buffer.data(),
                    static_cast<DWORD>(buffer.size()), &received, nullptr) || received == 0) break;
                instance->output_.append(std::string_view(buffer.data(), received));
            }
        });

        attribute_list attributes(instance->impl_->console);
        STARTUPINFOEXW startup{};
        startup.StartupInfo.cb = sizeof(startup);
        // The detached worker itself has stdin/stdout/stderr attached to NUL.
        // Explicit NULL startup handles prevent a ConPTY client inheriting
        // those OS-level NUL streams and immediately observing stdin EOF.
        // This matches the documented node-pty ConPTY process bootstrap.
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = nullptr;
        startup.StartupInfo.hStdOutput = nullptr;
        startup.StartupInfo.hStdError = nullptr;
        startup.lpAttributeList = attributes.get();
        PROCESS_INFORMATION process{};
        std::wstring command = command_line(config);
        std::vector<wchar_t> command_buffer(command.begin(), command.end());
        command_buffer.push_back(L'\0');
        const std::wstring executable = config.executable.wstring();
        const std::wstring workdir = config.workdir.wstring();
        if (!CreateProcessW(executable.c_str(), command_buffer.data(), nullptr, nullptr, FALSE,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
            nullptr, workdir.c_str(), &startup.StartupInfo, &process))
            winerror("CreateProcessW(ConPTY child)");
        instance->impl_->process = handle(process.hProcess);
        handle thread(process.hThread);
        // Keep the pseudoconsole endpoints alive through CreateProcessW.
        // Microsoft documents closing them *after* the client is created;
        // doing it before launch causes an immediate EOF for console clients.
        pc_input.reset();
        pc_output.reset();

        return terminal;
    }

    void pty::write(std::string_view bytes)
    {
        if (impl_->closed) throw std::runtime_error("terminal is closed");
        while (!bytes.empty())
        {
            DWORD written = 0;
            if (!WriteFile(impl_->input.value, bytes.data(),
                static_cast<DWORD>((std::min)(bytes.size(), std::size_t(65536))), &written, nullptr))
                winerror("WriteFile(ConPTY input)");
            if (!written) throw std::runtime_error("ConPTY input write returned zero bytes");
            bytes.remove_prefix(written);
        }
    }
    void pty::resize(int columns, int rows)
    {
        if (impl_->closed) throw std::runtime_error("terminal is closed");
        if (columns < 1 || columns > 32767 || rows < 1 || rows > 32767)
            throw std::invalid_argument("terminal dimensions must be between 1 and 32767");
        checked(ResizePseudoConsole(impl_->console,
            {static_cast<SHORT>(columns), static_cast<SHORT>(rows)}), "ResizePseudoConsole");
    }
    void pty::send_ctrl_c()
    {
        // Ctrl+C is terminal input, not a process-management operation.
        // Never inspect PIDs, terminate descendants or wait for an outcome.
        write("\x03");
    }
    void pty::kill()
    {
        if (impl_->closed) throw std::runtime_error("terminal is closed");
        if (!TerminateProcess(impl_->process.value, 1))
        {
            const DWORD code = GetLastError();
            DWORD exit_code = STILL_ACTIVE;
            if (code != ERROR_ACCESS_DENIED
                || !GetExitCodeProcess(impl_->process.value, &exit_code)
                || exit_code == STILL_ACTIVE)
            {
                SetLastError(code);
                winerror("TerminateProcess(ConPTY child)");
            }
        }
        // The worker sends the tool result before exiting and releasing its
        // PTY; ClosePseudoConsole and reader thread join must not delay it.
    }
    nlohmann::json pty::status() const
    {
        DWORD code = STILL_ACTIVE;
        if (!GetExitCodeProcess(impl_->process.value, &code)) winerror("GetExitCodeProcess(ConPTY child)");
        return {{"running", !impl_->closed && code == STILL_ACTIVE},
            {"pid", GetProcessId(impl_->process.value)},
            {"exitCode", code == STILL_ACTIVE ? nlohmann::json(nullptr) : nlohmann::json(code)}};
    }
    nlohmann::json pty::read(std::uint64_t cursor, std::size_t limit) const { return output_.read(cursor, limit); }
    void pty::close()
    {
        if (impl_->closed.exchange(true)) return;
        impl_->input.reset();
        if (impl_->console) { ClosePseudoConsole(impl_->console); impl_->console = nullptr; }
    }
}
