#pragma once
// @shared-leaf-reason: Independent Windows and Linux terminal channel primitives translate native failures
// into the same six-field Error while preserving each platform's original OS code.
// @shared-leaf-alternatives: Public-only translation would require leaves to discard native causes; separate
// platform-specific converters would duplicate and potentially diverge in schema.
#include <terminal>
#include <system_error>
namespace terminal::detail
{
inline Error native_error(std::string_view api, std::uint32_t code, std::string_view category = "win32")
{
    return {"terminal",
            std::string(api),
            "system_error",
            std::system_category().message(static_cast<int>(code)),
            {{{"api", api}, {"code", code}, {"category", category}}},
            {}};
}
inline Error capture(std::string_view operation, const std::exception& error)
{
    if (const auto* own = dynamic_cast<const ErrorException*>(&error))
        return own->error();
    nlohmann::json data = nlohmann::json::object();
    if (const auto* native = dynamic_cast<const std::system_error*>(&error))
        data = {{"code", native->code().value()}, {"category", native->code().category().name()}};
    return {"terminal", std::string(operation), "exception", error.what(), {std::move(data)}, {}};
}
} // namespace terminal::detail
