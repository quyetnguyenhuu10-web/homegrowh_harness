#include "windows/process/executable.h"
#include "windows/process/environment.h"
#include "error/error.shared_leaf.h"
#include <account_sandbox>
#include <Windows.h>
#include <fstream>
#include <iostream>
int main()
{
    namespace fs = std::filesystem;
    fs::path root;
    struct cleanup {
        fs::path root; bool created = false;
        ~cleanup() { if (created) { std::error_code code; fs::remove_all(root, code);
            if (code) std::cerr << nlohmann::json(account_sandbox::Error{"account_sandbox_test", "cleanup", "system_error",
                code.message(), {{{"api", "std::filesystem::remove_all"}, {"path", root.string()},
                    {"code", code.value()}, {"category", code.category().name()}}}, {}}).dump() << '\n'; } }
    } owned;
    try {
        root = fs::canonical(fs::current_path()) / ("command_discovery_" + std::to_string(GetCurrentProcessId()));
        owned.root = root;
        if (!fs::create_directory(root)) throw std::runtime_error("Command discovery fixture already exists");
        owned.created = true;
        wchar_t system[MAX_PATH]{};
        const auto count = GetSystemDirectoryW(system, MAX_PATH);
        if (!count) account_sandbox::detail::fail("GetSystemDirectoryW");
        if (count >= MAX_PATH) throw account_sandbox::ErrorException({"account_sandbox_test", "command_discovery", "buffer_too_small",
            "System directory path exceeded fixture capacity", {{{"api", "GetSystemDirectoryW"}, {"capacity", MAX_PATH}, {"returned", count}}}, {}});
        const auto expected = fs::path(system) / "cmd.exe";
        const auto found = account_sandbox::detail::resolve_executable(L"cmd", root, system);
        if (!fs::equivalent(found, expected)) throw std::runtime_error("Bare command did not resolve through supplied PATH");
        if (!fs::equivalent(account_sandbox::detail::resolve_executable(L"cmd.exe", root, system), expected))
            throw std::runtime_error("Explicit .exe name did not resolve");
        const auto space = root / "path with spaces";
        fs::create_directory(space); std::ofstream(space / "lookup.data") << "metadata fixture";
        if (account_sandbox::detail::resolve_executable(L"lookup.data", root, space.wstring()) != space / "lookup.data")
            throw std::runtime_error("PATH with spaces changed command discovery");
        try { (void)account_sandbox::detail::resolve_executable(L"cmd", root, space.wstring()); throw std::runtime_error("Lookup escaped explicit PATH"); }
        catch (const account_sandbox::ErrorException& error) {
            const auto packet = nlohmann::json(error.error());
            if (packet["data"][0]["api"] != "SearchPathW(executable size)" || !packet["data"][0].contains("code"))
                throw std::runtime_error("SearchPath native failure was not preserved");
        }
        const auto block = account_sandbox::detail::child_environment(root, space.wstring(), L".EXE;.CMD");
        const auto environment_value = [&](std::wstring_view key) {
            for (const wchar_t* cursor = block.data(); *cursor; cursor += wcslen(cursor) + 1) {
                const std::wstring_view entry(cursor);
                if (entry.size() > key.size() && entry[key.size()] == L'='
                    && _wcsnicmp(entry.data(), key.data(), key.size()) == 0)
                    return std::wstring(entry.substr(key.size() + 1));
            }
            return std::wstring{};
        };
        if (environment_value(L"PATH") != space.wstring() || environment_value(L"PATHEXT") != L".EXE;.CMD")
            throw std::runtime_error("Child lost command discovery environment");
        std::cout << "Bare command, explicit PATH, spaces, native errors and child PATH PASS\n";
        return 0;
    } catch (const std::exception& error) {
        std::cout << nlohmann::json(account_sandbox::detail::capture_error(error)).dump() << '\n'; return 1;
    }
}
