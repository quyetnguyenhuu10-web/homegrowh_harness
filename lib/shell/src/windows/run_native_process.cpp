#include "run_native_process.h"

#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <Windows.h>

#include <array>
#include <memory>
#include <string_view>
#include <system_error>
#include <thread>

namespace shell::detail
{
    namespace
    {
        struct handle_guard
        {
            HANDLE value = nullptr;
            ~handle_guard() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
            handle_guard() = default;
            handle_guard(const handle_guard&) = delete;
            handle_guard& operator=(const handle_guard&) = delete;
            void reset(HANDLE next = nullptr)
            {
                if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value);
                value = next;
            }
        };

        nlohmann::json system_error(std::string_view operation, DWORD code)
        {
            return {{"source", "Shell"}, {"operation", operation}, {"type", "system_error"},
                {"message", std::error_code(static_cast<int>(code), std::system_category()).message()},
                {"data", nlohmann::json::array({{
                    {"api_code", code}, {"code", code}, {"category", "win32"}, {"api", operation}
                }})}, {"causes", nlohmann::json::array()}};
        }

        std::wstring from_utf8(const std::string& source)
        {
            if (source.empty()) return {};
            const int needed = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
                source.data(), static_cast<int>(source.size()), nullptr, 0);
            if (!needed) throw std::system_error(
                static_cast<int>(GetLastError()), std::system_category(), "MultiByteToWideChar");
            std::wstring value(static_cast<std::size_t>(needed), L'\0');
            if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
                source.data(), static_cast<int>(source.size()), value.data(), needed) != needed)
                throw std::system_error(static_cast<int>(GetLastError()),
                    std::system_category(), "MultiByteToWideChar");
            return value;
        }

        std::wstring quote_command_argument(std::wstring_view value)
        {
            if (!value.empty() && value.find_first_of(L" \t\n\v\"") == std::wstring_view::npos)
                return std::wstring(value);
            std::wstring result(1, L'\"');
            std::size_t slashes = 0;
            for (wchar_t ch : value)
            {
                if (ch == L'\\') { ++slashes; continue; }
                if (ch == L'\"')
                {
                    result.append(slashes * 2 + 1, L'\\');
                    result.push_back(L'\"');
                    slashes = 0;
                    continue;
                }
                result.append(slashes, L'\\');
                slashes = 0;
                result.push_back(ch);
            }
            result.append(slashes * 2, L'\\');
            result.push_back(L'\"');
            return result;
        }

        void drain(HANDLE pipe, std::string& text, bool& truncated,
            std::optional<nlohmann::json>& failure, std::size_t limit)
        {
            std::array<char, 8192> bytes{};
            DWORD received = 0;
            while (ReadFile(pipe, bytes.data(), static_cast<DWORD>(bytes.size()), &received, nullptr))
            {
                if (received == 0) break;
                text.append(bytes.data(), received);
                if (limit && text.size() > limit)
                {
                    text.erase(0, text.size() - limit);
                    truncated = true;
                }
            }
            const DWORD error = GetLastError();
            if (error != ERROR_BROKEN_PIPE && error != ERROR_HANDLE_EOF)
                failure = system_error("ReadFile", error);
        }
    }

    ProcessOutcome run_native_process(const std::filesystem::path& executable,
        const std::vector<std::string>& arguments,
        const std::filesystem::path& working_directory, std::size_t max_output_bytes, command_line_mode mode)
    {
        ProcessOutcome result;
        try
        {
            SECURITY_ATTRIBUTES attributes{};
            attributes.nLength = sizeof(attributes);
            attributes.bInheritHandle = TRUE;
            handle_guard stdin_read, stdin_write, stdout_read, stdout_write, stderr_read, stderr_write;
            if (!CreatePipe(&stdin_read.value, &stdin_write.value, &attributes, 0)
                || !CreatePipe(&stdout_read.value, &stdout_write.value, &attributes, 0)
                || !CreatePipe(&stderr_read.value, &stderr_write.value, &attributes, 0))
            {
                result.error = system_error("CreatePipe", GetLastError());
                return result;
            }
            if (!SetHandleInformation(stdout_read.value, HANDLE_FLAG_INHERIT, 0)
                || !SetHandleInformation(stderr_read.value, HANDLE_FLAG_INHERIT, 0)
                || !SetHandleInformation(stdin_write.value, HANDLE_FLAG_INHERIT, 0))
            {
                result.error = system_error("SetHandleInformation", GetLastError());
                return result;
            }
            std::wstring command = quote_command_argument(executable.wstring());
            for (std::size_t i = 0; i < arguments.size(); ++i)
            {
                command.push_back(L' ');
                // cmd /S /C consumes shell syntax, not a CRT argv element.
                if (mode == command_line_mode::cmd_command && i + 1 == arguments.size())
                    command += L"\"" + from_utf8(arguments[i]) + L"\"";
                else command += quote_command_argument(from_utf8(arguments[i]));
            }
            STARTUPINFOW startup{};
            startup.cb = sizeof(startup);
            startup.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
            startup.wShowWindow = SW_HIDE;
            startup.hStdInput = stdin_read.value;
            startup.hStdOutput = stdout_write.value;
            startup.hStdError = stderr_write.value;
            PROCESS_INFORMATION info{};
            const auto directory = working_directory.wstring();
            if (!CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr,
                TRUE, CREATE_NO_WINDOW, nullptr,
                directory.empty() ? nullptr : directory.c_str(), &startup, &info))
            {
                result.error = system_error("CreateProcessW", GetLastError());
                return result;
            }
            handle_guard process, thread;
            process.value = info.hProcess;
            thread.value = info.hThread;
            stdin_read.reset();
            stdin_write.reset();
            stdout_write.reset();
            stderr_write.reset();

            std::optional<nlohmann::json> stdout_error, stderr_error;
            std::jthread out([&] {
                drain(stdout_read.value, result.stdout_text, result.stdout_truncated,
                    stdout_error, max_output_bytes);
            });
            std::jthread err([&] {
                drain(stderr_read.value, result.stderr_text, result.stderr_truncated,
                    stderr_error, max_output_bytes);
            });
            const DWORD waited = WaitForSingleObject(process.value, INFINITE);
            if (waited != WAIT_OBJECT_0)
                result.error = system_error("WaitForSingleObject",
                    waited == WAIT_FAILED ? GetLastError() : ERROR_INVALID_DATA);
            else
            {
                DWORD code = 0;
                if (!GetExitCodeProcess(process.value, &code))
                    result.error = system_error("GetExitCodeProcess", GetLastError());
                else
                    result.exit_code = code;
            }
            out.join();
            err.join();
            // Distinct pipe failures are retained even if process wait failed.
            if (stdout_error)
            {
                if (result.error) (*result.error)["causes"].push_back(std::move(*stdout_error));
                else result.error = std::move(stdout_error);
            }
            if (stderr_error)
            {
                if (result.error) (*result.error)["causes"].push_back(std::move(*stderr_error));
                else result.error = std::move(stderr_error);
            }
        }
        catch (const std::system_error& error)
        {
            // The UTF-8 conversion can throw with GetLastError; keep its code
            // rather than downgrading it to an unstructured exception message.
            result.error = system_error("MultiByteToWideChar", static_cast<DWORD>(error.code().value()));
            (*result.error)["message"] = error.what();
        }
        catch (const std::exception& error)
        {
            result.error = {{"source", "Shell"}, {"operation", "run_native_process"},
                {"type", "exception"}, {"message", error.what()},
                {"data", nlohmann::json::array()}, {"causes", nlohmann::json::array()}};
        }
        return result;
    }
}
