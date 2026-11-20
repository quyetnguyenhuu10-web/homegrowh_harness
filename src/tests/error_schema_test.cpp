#include "../include/homegrowth_error.h"

#include <nlohmann/json.hpp>
#include <stdexcept>
#include <system_error>
#include <iostream>

int main()
{
    using homegrowth::HHError;

    HHError original{"account_sandbox", "read", "system_error", "original",
        {{{"code", 5}, {"api", "CreateFileW"}, {"category", "win32"}}},
        {{"account_sandbox", "validate", "invalid_argument", "nested", {}, {}}}};
    const nlohmann::json expected = original;
    const account_sandbox::ErrorException forwarded(std::move(original));
    if (nlohmann::json(homegrowth::capture_error(forwarded, "dispatch")) != expected)
        return 1;

    const auto native = homegrowth::win32_error("GetModuleFileNameW", ERROR_ACCESS_DENIED);
    const nlohmann::json wire = native;
    if (wire.size() != 6 || !wire.at("data").is_array() || !wire.at("causes").is_array()
        || wire.at("data").at(0).at("code") != ERROR_ACCESS_DENIED
        || wire.at("data").at(0).at("api") != "GetModuleFileNameW"
        || wire.at("data").at(0).at("category") != "win32")
        return 2;

    const std::system_error system_failure(
        std::error_code(ERROR_FILE_NOT_FOUND, std::system_category()), "test");
    const auto system = homegrowth::capture_error(system_failure, "open_file");
    if (system.type != "system_error" || system.operation != "open_file"
        || system.data.at(0).at("code") != ERROR_FILE_NOT_FOUND)
        return 3;

    try { homegrowth::invalid_argument("dispatch", "invalid module"); }
    catch (const account_sandbox::ErrorException& failure)
    {
        const auto parsed = nlohmann::json(failure.error());
        if (parsed.size() != 6 || parsed.at("type") != "invalid_argument"
            || parsed.at("source") != "homegrowth_harness") return 4;
        std::cout << "MULTICALL_ERROR_SCHEMA=PASS\n";
        return 0;
    }
    return 5;
}
