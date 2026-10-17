#pragma once
#include <account_sandbox>
#include <Windows.h>
#include <exception>
#include <string_view>
#include <type_traits>
#include <utility>

namespace account_sandbox::detail
{
    Error native_error(std::string_view api, std::uint32_t code,
        std::string_view category = "win32", const std::filesystem::path& path = {});
    struct failure final : ErrorException
    {
        DWORD code;
        failure(const char* api, DWORD code, const std::filesystem::path& path = {});
    };
    [[noreturn]] void fail(const char* api, const std::filesystem::path& path = {});
    [[noreturn]] void invalid(std::string_view message, const std::filesystem::path& path = {});
    [[noreturn]] void nt_fail(const char* api, LONG code, const std::filesystem::path& path = {});
    Error capture_error(const std::exception& error);
    result error_result(const std::exception& error, std::optional<Error> previous = std::nullopt);
    void record_cleanup(const char* api, DWORD code, std::string_view category = "win32") noexcept;
    class cleanup_scope final
    {
        std::vector<Error> errors_;
        std::vector<Error>* previous_;
    public:
        cleanup_scope();
        ~cleanup_scope();
        result finish(result&& output);
    };
    template<class Operation>
    auto error_boundary(Operation&& operation)
    {
        cleanup_scope cleanup;
        try
        {
            if constexpr (std::is_void_v<std::invoke_result_t<Operation>>)
            {
                operation();
                auto status = cleanup.finish(result{});
                if (status.error) throw ErrorException(std::move(*status.error));
            }
            else
            {
                auto value = operation();
                auto status = cleanup.finish(result{});
                if (status.error) throw ErrorException(std::move(*status.error));
                return value;
            }
        }
        catch (const std::exception& error)
        {
            auto status = cleanup.finish(error_result(error));
            throw ErrorException(std::move(*status.error));
        }
    }
}
