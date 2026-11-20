#include "error.shared_leaf.h"
// @shared-leaf-reason: Independent Windows capability, filesystem and process leaves need one native
// error-to-six-field Error conversion and thread-local cleanup capture at the failing API boundary.
// @shared-leaf-alternatives: Public-only conversion would lose immediate GetLastError facts and leaf-scoped
// cleanup causes; copying conversion into each leaf would create competing error authorities.
#include <system_error>
#include <typeinfo>
#include <utility>

namespace account_sandbox
{
ErrorException::ErrorException(Error&& error) : std::runtime_error(error.message), error_(std::move(error)) {}
void to_json(nlohmann::json& json, const Error& error)
{
    json = {{"source", error.source},   {"operation", error.operation}, {"type", error.type},
            {"message", error.message}, {"data", error.data},           {"causes", error.causes}};
}
void from_json(const nlohmann::json& json, Error& error)
{
    error = {json.at("source").get<std::string>(),
             json.at("operation").get<std::string>(),
             json.at("type").get<std::string>(),
             json.at("message").get<std::string>(),
             json.at("data").get<nlohmann::json::array_t>(),
             json.at("causes").get<std::vector<Error>>()};
}
} // namespace account_sandbox

namespace account_sandbox::detail
{
namespace
{
thread_local std::vector<Error>* cleanup_errors = nullptr;
std::string path_text(const std::filesystem::path& path)
{
    const auto bytes = path.u8string();
    return {bytes.begin(), bytes.end()};
}
} // namespace

Error native_error(std::string_view api, std::uint32_t code, std::string_view category,
                   const std::filesystem::path& path)
{
    nlohmann::json facts{{"api", api}, {"code", code}, {"category", category}};
    if (!path.empty())
        facts["path"] = path_text(path);
    return {"account_sandbox", std::string(api), "system_error", std::string(api), {std::move(facts)}, {}};
}
failure::failure(const char* api, DWORD error, const std::filesystem::path& path)
    : ErrorException(native_error(api, error, "win32", path)), code(error)
{
}
void fail(const char* api, const std::filesystem::path& path)
{
    const auto code = GetLastError();
    throw failure(api, code, path);
}
void invalid(std::string_view message, const std::filesystem::path& path)
{
    nlohmann::json::array_t data;
    if (!path.empty())
        data.push_back({{"path", path_text(path)}});
    throw ErrorException(
        {"account_sandbox", "validate", "invalid_argument", std::string(message), std::move(data), {}});
}
void nt_fail(const char* api, LONG code, const std::filesystem::path& path)
{
    throw ErrorException(native_error(api, static_cast<std::uint32_t>(code), "ntstatus", path));
}
Error capture_error(const std::exception& error)
{
    if (const auto* owned = dynamic_cast<const ErrorException*>(&error))
        return owned->error();
    if (const auto* filesystem = dynamic_cast<const std::filesystem::filesystem_error*>(&error))
        return {"account_sandbox",
                "filesystem",
                "system_error",
                error.what(),
                {{{"code", filesystem->code().value()},
                  {"category", filesystem->code().category().name()},
                  {"path", path_text(filesystem->path1())},
                  {"path2", path_text(filesystem->path2())}}},
                {}};
    if (const auto* system = dynamic_cast<const std::system_error*>(&error))
        return {"account_sandbox",
                "system",
                "system_error",
                error.what(),
                {{{"code", system->code().value()}, {"category", system->code().category().name()}}},
                {}};
    return {"account_sandbox",
            "execute",
            "exception",
            error.what(),
            {{{"exception_type", typeid(error).name()}}},
            {}};
}
result error_result(const std::exception& error, std::optional<Error> previous)
{
    result output;
    output.error = capture_error(error);
    if (previous)
        output.error->causes.push_back(std::move(*previous));
    output.message = output.error->message;
    if (const auto* native = dynamic_cast<const failure*>(&error))
        output.native_error = native->code;
    else if (!output.error->data.empty() && output.error->data.front().is_object() &&
             output.error->data.front().contains("code") &&
             output.error->data.front()["code"].is_number_integer())
        output.native_error = output.error->data.front()["code"].get<std::uint32_t>();
    return output;
}
void record_cleanup(const char* api, DWORD code, std::string_view category) noexcept
{
    if (code != ERROR_SUCCESS && cleanup_errors)
        try
        {
            cleanup_errors->push_back(native_error(api, code, category));
        }
        catch (...)
        {
        }
}
cleanup_scope::cleanup_scope() : previous_(std::exchange(cleanup_errors, &errors_)) {}
cleanup_scope::~cleanup_scope() { cleanup_errors = previous_; }
result cleanup_scope::finish(result&& output)
{
    if (!errors_.empty())
    {
        if (output.error)
            errors_.insert(errors_.begin(), std::move(*output.error));
        output.error =
            Error{"account_sandbox", "cleanup", "cleanup_error", "Native resource cleanup failed", {},
                  std::move(errors_)};
        output.message = output.error->message;
    }
    return std::move(output);
}
} // namespace account_sandbox::detail
