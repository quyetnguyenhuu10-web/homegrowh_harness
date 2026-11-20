#include "stdin_dispatch.h"
#include "include/homegrowth_error.h"

#include <Windows.h>

#include <nlohmann/json.hpp>

#include <limits>
#include <string>
#include <string_view>

namespace homegrowth
{
    namespace
    {
        constexpr std::size_t max_header_bytes = 64 * 1024;
        constexpr std::size_t max_arguments = 256;

        [[noreturn]] void invalid_header(std::string message)
        {
            throw account_sandbox::ErrorException(HHError{
                "homegrowth_harness", "stdin_dispatch", "protocol_error",
                std::move(message), {}, {}});
        }

        // Do not use std::getline(std::cin) here. It is allowed to read ahead
        // into the bytes that an original role expects to receive from stdin.
        std::string read_header()
        {
            const HANDLE handle = GetStdHandle(STD_INPUT_HANDLE);
            if (handle == nullptr || handle == INVALID_HANDLE_VALUE)
                throw account_sandbox::ErrorException(
                    win32_error("GetStdHandle(stdin_dispatch)",
                        handle == nullptr ? ERROR_INVALID_HANDLE : GetLastError()));

            std::string line;
            bool terminated = false;
            for (std::size_t index = 0; index < max_header_bytes; ++index)
            {
                char byte = 0;
                DWORD count = 0;
                if (!ReadFile(handle, &byte, 1, &count, nullptr))
                {
                    const DWORD code = GetLastError();
                    // When a pipe writer closes before the header, Windows
                    // reports ERROR_BROKEN_PIPE instead of a zero-byte EOF.
                    if (code == ERROR_BROKEN_PIPE || code == ERROR_HANDLE_EOF)
                        invalid_header("Missing newline-terminated JSON dispatch header");
                    throw account_sandbox::ErrorException(
                        win32_error("ReadFile(stdin_dispatch)", code));
                }
                if (count == 0)
                    invalid_header("Missing newline-terminated JSON dispatch header");
                if (byte == '\n')
                {
                    terminated = true;
                    break;
                }
                line.push_back(byte);
            }
            if (!terminated)
                invalid_header("Dispatch header exceeds 64 KiB or has no newline");
            if (!line.empty() && line.back() == '\r') line.pop_back();
            if (line.size() >= 3
                && static_cast<unsigned char>(line[0]) == 0xef
                && static_cast<unsigned char>(line[1]) == 0xbb
                && static_cast<unsigned char>(line[2]) == 0xbf)
                line.erase(0, 3);
            return line;
        }

        std::wstring from_utf8(const std::string& text)
        {
            if (text.find('\0') != std::string::npos)
                invalid_header("Module and arguments cannot contain NUL bytes");
            if (text.size() > static_cast<std::size_t>((std::numeric_limits<int>::max)()))
                invalid_header("Dispatch argument is too long");
            if (text.empty()) return {};

            const auto size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
                text.data(), static_cast<int>(text.size()), nullptr, 0);
            if (!size)
                invalid_header("Module and arguments must be valid UTF-8");
            std::wstring wide(static_cast<std::size_t>(size), L'\0');
            if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
                    text.data(), static_cast<int>(text.size()), wide.data(), size))
                throw account_sandbox::ErrorException(
                    win32_error("MultiByteToWideChar(stdin_dispatch)", GetLastError()));
            return wide;
        }
    }

    StdinDispatch read_stdin_dispatch(std::wstring_view fixed_module)
    {
        const auto header = read_header();
        nlohmann::json request;
        try
        {
            request = nlohmann::json::parse(header);
        }
        catch (const nlohmann::json::parse_error&)
        {
            throw account_sandbox::ErrorException(
                HHError{"homegrowth_harness", "stdin_dispatch", "protocol_error",
                    "Invalid JSON dispatch header", {}, {}});
        }
        if (!request.is_object())
            invalid_header("Dispatch header must be a JSON object");
        if (request.contains("module") && (!request.at("module").is_string()
            || request.at("module").get_ref<const std::string&>().empty()))
            invalid_header("'module' must be a nonempty string");
        if (fixed_module.empty() && !request.contains("module"))
            invalid_header("Dispatch header requires a nonempty string 'module'");
        if (!fixed_module.empty() && request.contains("module")
            && from_utf8(request.at("module").get<std::string>()) != fixed_module)
            invalid_header("Dispatch header module conflicts with the CLI-selected module");

        const bool has_args = request.contains("args");
        const bool has_arguments = request.contains("arguments");
        if (has_args && has_arguments)
            invalid_header("Use either 'args' or 'arguments', not both");
        for (auto field = request.begin(); field != request.end(); ++field)
            if (field.key() != "module" && field.key() != "args" && field.key() != "arguments")
                invalid_header("Unknown dispatch header field: " + field.key());
        const nlohmann::json* args = has_args ? &request.at("args")
            : has_arguments ? &request.at("arguments") : nullptr;
        if (args && (!args->is_array() || args->size() > max_arguments))
            invalid_header("'args' must be an array of at most 256 strings");

        StdinDispatch result;
        result.arguments.reserve(1 + (args ? args->size() : 0));
        result.arguments.push_back(fixed_module.empty()
            ? from_utf8(request.at("module").get<std::string>())
            : std::wstring(fixed_module));
        if (args)
            for (const auto& item : *args)
            {
                if (!item.is_string())
                    invalid_header("Every dispatch argument must be a string");
                result.arguments.push_back(from_utf8(item.get<std::string>()));
            }
        result.pointers.reserve(result.arguments.size() + 1);
        for (auto& argument : result.arguments)
            result.pointers.push_back(argument.data());
        result.pointers.push_back(nullptr);
        return result;
    }

    stdin_dispatch::stdin_dispatch() : data_(read_stdin_dispatch()) {}
    stdin_dispatch::stdin_dispatch(std::wstring_view module)
        : data_(read_stdin_dispatch(module)) {}

    int stdin_dispatch::argc() const noexcept
    {
        return static_cast<int>(data_.arguments.size());
    }

    wchar_t** stdin_dispatch::argv() noexcept
    {
        return data_.pointers.data();
    }
}
