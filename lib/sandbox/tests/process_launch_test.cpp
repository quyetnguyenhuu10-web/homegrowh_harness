#ifndef NOMINMAX
#define NOMINMAX
#endif

#include "windows/process/process_launch.h"
#include "windows/process/native_resource.shared_leaf.h"

#include <Shellapi.h>

#include <array>
#include <chrono>
#include <iostream>
#include <stdexcept>
#include <string>
#include <type_traits>
#include <utility>
#include <vector>

namespace
{
using namespace sandbox::detail::process::windows;

void require(bool condition, const char* message)
{
    if (!condition)
        throw std::runtime_error(message);
}

void command_round_trip()
{
    sandbox::process_request request;
    request.executable = L"C:\\Program Files\\fixture.exe";
    request.arguments = {"",   "plain",       "white space", "tab\tvalue", "quote\"inside", "trailing path\\",
                         "\\", "\xE2\x98\x83"};
    const std::vector<std::wstring> expected = {
        request.executable.wstring(), L"",   L"plain", L"white space", L"tab\tvalue", L"quote\"inside",
        L"trailing path\\",           L"\\", L"\u2603"};
    auto command = command_line(request);
    require(command.value.has_value() && !command.error, "command construction failed");
    int count = 0;
    auto* arguments = CommandLineToArgvW(command.value->c_str(), &count);
    unique_local_memory storage(arguments);
    require(arguments != nullptr && static_cast<std::size_t>(count) == expected.size(),
            "command quoting changed argv size");
    for (int index = 0; index < count; ++index)
        require(arguments[index] == expected[static_cast<std::size_t>(index)],
                "command quoting changed an argument");

    request.arguments = {std::string("\xC3\x28", 2)};
    auto rejected = command_line(request);
    require(!rejected.value && rejected.error.has_value(), "invalid UTF-8 was accepted");
    const auto& failure = *rejected.error;
    require(failure.source == "sandbox" && failure.operation == "MultiByteToWideChar(process argument)" &&
                failure.type == "system_error" && failure.causes.empty(),
            "UTF-8 error envelope changed");
    require(failure.data.front().at("code") == ERROR_NO_UNICODE_TRANSLATION &&
                failure.data.front().at("api") == "MultiByteToWideChar" &&
                failure.data.front().at("category") == std::system_category().name(),
            "UTF-8 error lost native facts");
}

void attribute_storage_and_handles()
{
    auto attributes = create_attribute_list();
    require(attributes.value.has_value() && !attributes.error, "attribute storage allocation failed");
    SECURITY_ATTRIBUTES security{};
    security.nLength = sizeof(security);
    security.bInheritHandle = TRUE;
    DWORD handles_before = 0;
    require(GetProcessHandleCount(GetCurrentProcess(), &handles_before) != FALSE,
            "could not observe initial process handle count");
    auto event = own_handle(CreateEventW(&security, TRUE, FALSE, nullptr));
    require(event != nullptr, "test event allocation failed");
    const std::array<HANDLE, 3> handles{static_cast<HANDLE>(event.get()), static_cast<HANDLE>(event.get()),
                                        static_cast<HANDLE>(event.get())};
    auto inherited =
        inherit_handles(static_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attributes.value->get()), handles);
    require(inherited.value.has_value() && !inherited.error, "inherited handle attribute failed");

    HANDLE raw = static_cast<HANDLE>(event.get());
    auto moved = std::move(event);
    require(!event && moved.get() == raw, "native handle ownership was copied instead of transferred");
    DWORD handles_owned = 0;
    require(GetProcessHandleCount(GetCurrentProcess(), &handles_owned) != FALSE &&
                handles_owned == handles_before + 1,
            "native handle was not uniquely owned");
    moved.reset();
    // Strict handle checking raises STATUS_INVALID_HANDLE for a query on a
    // closed handle. Observe the native count instead of issuing an invalid API call.
    DWORD handles_after = 0;
    require(GetProcessHandleCount(GetCurrentProcess(), &handles_after) != FALSE &&
                handles_after == handles_before,
            "native handle scope did not close its resource");
}

void causal_cleanup_error()
{
    sandbox::Error primary{"fixture",
                           "launch",
                           "dependency_error",
                           "original failure",
                           {nlohmann::json{{"path", "fixture.exe"}, {"native_code", 5}}},
                           {sandbox::Error{"native", "read", "system_error", "root", {109}, {}}}};
    const nlohmann::json original = primary;
    const auto preserved = attach_suspended_cleanup_error(primary, ERROR_SUCCESS);
    require(nlohmann::json(preserved) == original, "successful cleanup changed the original error");
    const auto combined = attach_suspended_cleanup_error(primary, ERROR_ACCESS_DENIED);
    require(combined.causes.size() == 2 && nlohmann::json(combined.causes.front()) == original,
            "cleanup wrapper lost the original causal tree");
    require(combined.causes.back().operation == "TerminateProcess" &&
                combined.causes.back().data.front().at("code") == ERROR_ACCESS_DENIED,
            "cleanup wrapper lost its independent native error");
    require(timeout_value(std::chrono::milliseconds{0}) == 1 &&
                timeout_value(std::chrono::milliseconds{17}) == 17 &&
                timeout_value(std::chrono::milliseconds::max()) == INFINITE - 1,
            "native timeout mapping changed");
}
} // namespace

int main()
{
    static_assert(!std::is_copy_constructible_v<unique_handle>);
    static_assert(std::is_move_constructible_v<unique_handle>);
    try
    {
        command_round_trip();
        attribute_storage_and_handles();
        causal_cleanup_error();
        std::cout << "Windows process launch primitives, native errors and resource cleanup PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
