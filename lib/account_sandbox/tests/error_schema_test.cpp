#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include <Windows.h>
#include <iostream>
#include <system_error>

int wmain()
{
    using namespace account_sandbox;
    using namespace account_sandbox::detail;
    try
    {
        Error original{"native", "read", "system_error", "original message",
            {{{"code", 5}, {"api", "CreateFileW"}, {"path", "D:\\Tiếng Việt\\file"}},
             nlohmann::json::array({1, true, nullptr})},
            {{"low", "lookup", "system_error", "cause", {{{"category", "win32"}, {"code", 1332}}}, {}}}};
        const nlohmann::json wire = original;
        const auto decoded = wire.get<Error>();
        if (nlohmann::json(decoded) != wire || !wire["data"].is_array() || !wire["causes"].is_array() || wire.size() != 6)
            invalid("Six-field error round-trip changed payload");
        Error forwarded = original;
        const ErrorException forwarded_exception(std::move(forwarded));
        if (nlohmann::json(capture_error(forwarded_exception)) != wire ||
            !error_result(forwarded_exception).error ||
            nlohmann::json(*error_result(forwarded_exception).error) != wire)
            invalid("Error boundary changed an existing six-field error");
        const std::system_error system_failure(
            std::error_code(ERROR_ACCESS_DENIED, std::system_category()), "native system probe");
        const auto system_error = capture_error(system_failure);
        if (system_error.type != "system_error" || system_error.data.size() != 1 ||
            system_error.data.at(0).at("code") != ERROR_ACCESS_DENIED ||
            system_error.data.at(0).at("category") != std::system_category().name())
            invalid("Native system error code or category was lost");
        bool native_preserved = false;
        try { (void)testing::lookup_local_account_sid(L"HH_NoSuchUser_" + std::to_wstring(GetTickCount64())); }
        catch (const ErrorException& error)
        {
            const auto& facts = error.error().data.at(0);
            native_preserved = error.error().type == "system_error" &&
                facts.at("code") == ERROR_NONE_MAPPED && facts.at("category") == "win32" &&
                facts.at("api").get<std::string>().starts_with("LookupAccountNameW");
        }
        if (!native_preserved) invalid("Native account lookup error was lost");
        cleanup_scope cleanup;
        record_cleanup("CloseHandle(test)", ERROR_INVALID_HANDLE);
        result failed;
        failed.error = original;
        auto combined = cleanup.finish(std::move(failed));
        if (!combined.error || combined.error->causes.size() != 2 ||
            nlohmann::json(combined.error->causes[0]) != wire ||
            combined.error->causes[1].data.at(0).at("code") != ERROR_INVALID_HANDLE)
            invalid("Cleanup error replaced original failure");
        auto additional = error_result(std::runtime_error("Stream finalization failed"), original);
        if (!additional.error || additional.error->causes.size() != 1 ||
            nlohmann::json(additional.error->causes[0]) != wire ||
            additional.error->message != "Stream finalization failed")
            invalid("Secondary exception erased the previously reported failure");
        std::cout << "ERROR_ROUNDTRIP=PASS NATIVE_CODE=PASS CLEANUP_CAUSES=PASS SECONDARY_CAUSE=PASS\n";
        return 0;
    }
    catch (const std::exception& error) { std::cerr << error.what() << '\n'; return 1; }
}
