#include "runtime_argv.h"
#include "error.h"

#include <Windows.h>

#include <string>

namespace homegrowth
{
    runtime_argv::runtime_argv(int argc, wchar_t** argv, std::string_view operation)
    {
        if (argc < 0 || (argc > 0 && !argv))
            invalid_argument(operation, "Invalid runtime argument vector");

        strings_.reserve(static_cast<std::size_t>(argc));
        for (int index = 0; index < argc; ++index)
        {
            if (!argv[index]) invalid_argument(operation, "Null runtime argument");
            const int length = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS,
                argv[index], -1, nullptr, 0, nullptr, nullptr);
            if (!length)
                throw account_sandbox::ErrorException(
                    win32_error("WideCharToMultiByte(runtime arguments)", GetLastError()));
            std::string utf8(static_cast<std::size_t>(length), '\0');
            if (!WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS,
                argv[index], -1, utf8.data(), length, nullptr, nullptr))
                throw account_sandbox::ErrorException(
                    win32_error("WideCharToMultiByte(runtime arguments)", GetLastError()));
            utf8.pop_back();
            strings_.push_back(std::move(utf8));
        }

        pointers_.reserve(strings_.size() + 1);
        for (auto& string : strings_) pointers_.push_back(string.data());
        pointers_.push_back(nullptr);
    }

    int runtime_argv::invoke(int (*entry)(int, char**))
    {
        return entry(static_cast<int>(strings_.size()), pointers_.data());
    }
}
