#include <secrets>

#include <array>
#include <cerrno>
#include <cstddef>
#include <exception>
#include <filesystem>
#include <iostream>
#include <string>
#include <system_error>
#include <typeinfo>
#include <utility>
#if !defined(_WIN32)
#include <fcntl.h>
#include <unistd.h>
#include <sys/stat.h>
#endif

#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#endif

namespace
{
    using Json = nlohmann::json;

    void wipe_memory(void* memory, std::size_t bytes) noexcept
    {
        if (memory == nullptr || bytes == 0)
            return;
#if defined(_WIN32)
        SecureZeroMemory(memory, bytes);
#else
        volatile unsigned char* current =
            static_cast<volatile unsigned char*>(memory);
        while (bytes-- != 0)
            *current++ = 0;
#endif
    }

    struct StringWiper final
    {
        std::string& value;

        ~StringWiper() noexcept
        {
            if (!value.empty())
                wipe_memory(value.data(), value.size());
            std::string empty;
            value.swap(empty);
        }
    };

    secrets::Error runtime_error(
        std::string operation,
        std::string type,
        std::string message,
        Json data = Json::object())
    {
        secrets::Error error{
            "credential_runtime",
            std::move(operation),
            std::move(type),
            std::move(message),
            {},
            {}};
        if (!data.is_object() || !data.empty())
            error.data.push_back(std::move(data));
        return error;
    }

    secrets::Error exception_error(
        const char* operation,
        const std::exception& exception)
    {
        Json data = {
            {"exception_type", typeid(exception).name()}
        };
        if (const auto* system = dynamic_cast<const std::system_error*>(&exception))
        {
            data["code"] = system->code().value();
            data["category"] = system->code().category().name();
            return runtime_error(operation, "system_error", exception.what(), std::move(data));
        }
        if (const auto* json = dynamic_cast<const Json::exception*>(&exception))
        {
            data["id"] = json->id;
            if (const auto* parse = dynamic_cast<const Json::parse_error*>(json))
                data["byte"] = parse->byte;
            return runtime_error(operation, "protocol_error", exception.what(), std::move(data));
        }
        return runtime_error(operation, "exception_error", exception.what(), std::move(data));
    }

    Json success(Json value, const secrets::Error& error)
    {
        return {
            {"value", std::move(value)},
            {"error", error}
        };
    }

    secrets::Error success_error(
        std::string operation,
        std::string message,
        Json data = Json::object())
    {
        secrets::Error error{
            "secrets",
            std::move(operation),
            "success",
            std::move(message),
            {},
            {}};
        if (!data.is_object() || !data.empty())
            error.data.push_back(std::move(data));
        return error;
    }

    Json failure(const secrets::Error& error)
    {
        return {
            {"value", nullptr},
            {"error", error}
        };
    }

    secrets::SecretOperationResult read_input(std::string& raw)
    {
        try
        {
            std::array<char, 8192> buffer{};
            while (std::cin)
            {
                errno = 0;
                std::cin.read(
                    buffer.data(),
                    static_cast<std::streamsize>(buffer.size()));
                const int code = errno;
                raw.append(
                    buffer.data(),
                    static_cast<std::size_t>(std::cin.gcount()));
                if (std::cin.bad() || (std::cin.fail() && !std::cin.eof()))
                {
                    Json data = {
                        {"api", "std::cin.read"},
                        {"rdstate", std::cin.rdstate()}
                    };
                    if (code != 0)
                    {
                        data["code"] = code;
                        data["category"] = std::generic_category().name();
                        return secrets::SecretOperationResult::failure(runtime_error(
                            "read_input",
                            "system_error",
                            std::generic_category().message(code),
                            std::move(data)));
                    }
                    return secrets::SecretOperationResult::failure(runtime_error(
                        "read_input",
                        "io_error",
                        "Input stream failed",
                        std::move(data)));
                }
            }
            return secrets::SecretOperationResult::success(std::monostate{});
        }
        catch (const std::exception& exception)
        {
            return secrets::SecretOperationResult::failure(
                exception_error("read_input", exception));
        }
        catch (...)
        {
            return secrets::SecretOperationResult::failure(runtime_error(
                "read_input",
                "unknown_exception",
                "Non-standard exception"));
        }
    }

    secrets::Result<Json> parse_input(const std::string& raw)
    {
        try
        {
            return secrets::Result<Json>::success(Json::parse(raw));
        }
        catch (const std::exception& exception)
        {
            Json data = {
                {"exception_type", typeid(exception).name()},
                {"input_bytes", raw.size()}
            };
            if (const auto* json = dynamic_cast<const Json::exception*>(&exception))
            {
                data["id"] = json->id;
                if (const auto* parse = dynamic_cast<const Json::parse_error*>(json))
                    data["byte"] = parse->byte;
            }
            secrets::Error error = runtime_error(
                "parse_input",
                "protocol_error",
                "Input is not valid JSON",
                std::move(data));
            return secrets::Result<Json>::failure(std::move(error));
        }
        catch (...)
        {
            return secrets::Result<Json>::failure(runtime_error(
                "parse_input",
                "unknown_exception",
                "Non-standard exception",
                {{"input_bytes", raw.size()}}));
        }
    }

    secrets::Result<std::string> required_string(
        const Json& input,
        const char* field)
    {
        const auto found = input.find(field);
        if (found == input.end())
        {
            return secrets::Result<std::string>::failure(runtime_error(
                "validate_request",
                "validation_error",
                std::string(field) + " is required",
                {{"field", field}}));
        }
        if (!found->is_string())
        {
            return secrets::Result<std::string>::failure(runtime_error(
                "validate_request",
                "validation_error",
                std::string(field) + " must be a string",
                {{"field", field}, {"value_type", found->type_name()}}));
        }
        return secrets::Result<std::string>::success(found->get<std::string>());
    }

    secrets::Result<std::monostate> require_field_count(
        const Json& input,
        std::size_t expected,
        const char* operation)
    {
        if (input.size() == expected)
        {
            return secrets::Result<std::monostate>::success(
                std::monostate{});
        }
        return secrets::Result<std::monostate>::failure(runtime_error(
            "validate_request",
            "validation_error",
            "Request contains unexpected fields",
            {{"operation", operation},
             {"expected_fields", expected},
             {"actual_fields", input.size()}}));
    }

    Json execute(Json& input)
    {
        if (!input.is_object())
        {
            return failure(runtime_error(
                "validate_request",
                "validation_error",
                "Request must be a JSON object",
                {{"value_type", input.type_name()}}));
        }

        auto operation = required_string(input, "operation");
        if (operation.error)
            return failure(*operation.error);
        auto signature = required_string(input, "signature");
        if (signature.error)
            return failure(*signature.error);

        if (*operation.value == "set")
        {
            const auto value_field = input.find("value");
            if (value_field == input.end())
            {
                return failure(runtime_error(
                    "validate_request",
                    "validation_error",
                    "value is required",
                    {{"field", "value"}}));
            }
            if (!value_field->is_string())
            {
                return failure(runtime_error(
                    "validate_request",
                    "validation_error",
                    "value must be a string",
                    {{"field", "value"}, {"value_type", value_field->type_name()}}));
            }

            auto fields = require_field_count(input, 3, "set");
            if (fields.error)
                return failure(*fields.error);

            std::string& value = value_field->get_ref<std::string&>();
            StringWiper wipe_value{value};
            auto result = secrets::set(*signature.value, value);
            if (result.error)
                return failure(*result.error);
            return success(
                true,
                success_error(
                    "set",
                    "Secret stored successfully",
                    {{"signature", *signature.value}}));
        }

        if (*operation.value == "erase")
        {
            auto fields = require_field_count(input, 2, "erase");
            if (fields.error)
                return failure(*fields.error);

            auto result = secrets::erase(*signature.value);
            if (result.error)
                return failure(*result.error);
            return success(
                true,
                success_error(
                    "erase",
                    "Secret erased successfully",
                    {{"signature", *signature.value}}));
        }

        if (*operation.value == "exists")
        {
            auto fields = require_field_count(input, 2, "exists");
            if (fields.error)
                return failure(*fields.error);

            auto result = secrets::resolve_secure(*signature.value);
            if (result.value)
                return success(
                    true,
                    success_error(
                        "exists",
                        "Secret exists",
                        {{"signature", *signature.value}}));
            if (result.error && result.error->type == "not_found")
                return success(
                    false,
                    success_error(
                        "exists",
                        "Secret does not exist",
                        {{"signature", *signature.value}}));
            return failure(*result.error);
        }

        // Native-only, one-shot file bridge for CLIs that accept credentials
        // exclusively as file:<path>. The secret never appears on stdout or
        // argv; the caller creates an isolated temp directory and must unlink
        // the file immediately after tunnel-client has consumed it.
        if (*operation.value == "materialize")
        {
            auto fields = require_field_count(input, 3, "materialize");
            if (fields.error) return failure(*fields.error);
            if (*signature.value != "hh/chatgpt_web")
                return failure(runtime_error("materialize", "validation_error",
                    "Only the ChatGPT Web tunnel secret can be materialized"));
            auto path = required_string(input, "path");
            if (path.error) return failure(*path.error);
            const std::filesystem::path target =
                std::filesystem::u8path(*path.value);
            if (!target.is_absolute() || target.filename().empty())
                return failure(runtime_error("materialize", "validation_error",
                    "A new absolute destination file is required"));
            const auto temp_root = std::filesystem::weakly_canonical(
                std::filesystem::temp_directory_path());
            const auto parent = std::filesystem::weakly_canonical(
                target.parent_path());
            if (parent.parent_path() != temp_root
                || parent.filename().string().rfind("hh-web-tunnel-", 0) != 0
                || target.filename() != "one-shot-key")
                return failure(runtime_error("materialize", "validation_error",
                    "Secret file must be inside an isolated ChatGPT Web temporary directory"));
            auto value = secrets::resolve_secure(*signature.value);
            if (value.error) return failure(*value.error);
#if defined(_WIN32)
            HANDLE handle = CreateFileW(target.c_str(), GENERIC_WRITE, 0,
                nullptr, CREATE_NEW, FILE_ATTRIBUTE_TEMPORARY, nullptr);
            if (handle == INVALID_HANDLE_VALUE)
                return failure(runtime_error("materialize", "io_error",
                    "Could not create exclusive temporary secret file"));
            const auto view = value.value->view();
            DWORD written = 0;
            const bool ok = view.size() <= MAXDWORD
                && WriteFile(handle, view.data(), static_cast<DWORD>(view.size()),
                    &written, nullptr) && written == view.size();
            CloseHandle(handle);
            if (!ok)
            {
                DeleteFileW(target.c_str());
                return failure(runtime_error("materialize", "io_error",
                    "Could not write temporary secret"));
            }
#else
            const int fd = open(target.c_str(), O_WRONLY | O_CREAT | O_EXCL, 0600);
            if (fd < 0) return failure(runtime_error("materialize", "io_error",
                "Could not create exclusive temporary secret file"));
            const auto view = value.value->view();
            const bool ok = write(fd, view.data(), view.size()) ==
                static_cast<ssize_t>(view.size());
            close(fd);
            if (!ok)
            {
                unlink(target.c_str());
                return failure(runtime_error("materialize", "io_error",
                    "Could not write temporary secret"));
            }
#endif
            return success(true, success_error("materialize",
                "Temporary secret file created"));
        }

        return failure(runtime_error(
            "dispatch",
            "validation_error",
            "operation must be set, erase, exists or materialize",
            {{"operation", *operation.value}}));
    }

    Json run()
    {
        std::string raw;
        StringWiper wipe_raw{raw};
        auto input = read_input(raw);
        if (input.error)
            return failure(*input.error);

        auto parsed = parse_input(raw);
        if (parsed.error)
            return failure(*parsed.error);
        return execute(*parsed.value);
    }

    int write_output(const Json& output)
    {
        try
        {
            const std::string encoded = output.dump();
            errno = 0;
            std::cout.write(
                encoded.data(),
                static_cast<std::streamsize>(encoded.size()));
            std::cout.flush();
            if (std::cout)
                return 0;

            const int code = errno;
            Json data = {
                {"api", "std::cout.write"},
                {"rdstate", std::cout.rdstate()}
            };
            secrets::Error error;
            if (code != 0)
            {
                data["code"] = code;
                data["category"] = std::generic_category().name();
                error = runtime_error(
                    "write_output",
                    "system_error",
                    std::generic_category().message(code),
                    std::move(data));
            }
            else
            {
                error = runtime_error(
                    "write_output",
                    "io_error",
                    "Output stream failed",
                    std::move(data));
            }
            std::cerr << failure(error).dump();
            return 1;
        }
        catch (const std::exception& exception)
        {
            std::cerr << failure(exception_error("write_output", exception)).dump();
            return 1;
        }
        catch (...)
        {
            std::cerr << failure(runtime_error(
                "write_output",
                "unknown_exception",
                "Non-standard exception")).dump();
            return 1;
        }
    }
}

int main()
{
    try
    {
        return write_output(run());
    }
    catch (const std::exception& exception)
    {
        return write_output(failure(exception_error("execute", exception)));
    }
    catch (...)
    {
        return write_output(failure(runtime_error(
            "execute",
            "unknown_exception",
            "Non-standard exception")));
    }
}
