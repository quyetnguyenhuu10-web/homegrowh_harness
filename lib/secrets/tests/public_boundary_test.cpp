#include <secrets>
#include "memory/wipe.shared_leaf.h"

#include <array>
#include <iostream>
#include <stdexcept>
#include <string>
#include <system_error>
#include <type_traits>

namespace
{
int backend_calls = 0;
std::string backend_operation;
enum class backend_mode
{
    success,
    failure,
    exception,
    unknown_exception
};
backend_mode mode = backend_mode::success;

const secrets::Error original_error{
    "fixture_backend",
    "read",
    "system_error",
    "native failure",
    {nlohmann::json{{"code", 5}, {"api", "fixture_read"}, {"path", "fixture"}}},
    {secrets::Error{"fixture_transport", "receive", "io_error", "closed", {109}, {}}}};

void require(bool condition, const char* message)
{
    if (!condition)
        throw std::runtime_error(message);
}

void observe(const char* operation)
{
    ++backend_calls;
    backend_operation = operation;
    if (mode == backend_mode::exception)
        throw std::system_error(std::make_error_code(std::errc::permission_denied), "fixture failure");
    if (mode == backend_mode::unknown_exception)
        throw 7;
}

secrets::SecretResult read(const char* operation)
{
    observe(operation);
    if (mode == backend_mode::failure)
        return secrets::SecretResult::failure(secrets::Error(original_error));
    return secrets::SecretResult::success(std::string("fixture\0bytes", 13));
}

secrets::SecretOperationResult write(const char* operation)
{
    observe(operation);
    if (mode == backend_mode::failure)
        return secrets::SecretOperationResult::failure(secrets::Error(original_error));
    return secrets::SecretOperationResult::success(std::monostate{});
}

template <class T> void invalid(const secrets::Result<T>& result, const char* operation)
{
    require(!result.value && result.error.has_value(), "invalid input did not return an error-only Result");
    require(result.error->source == "secrets" && result.error->operation == operation &&
                result.error->type == "validation_error",
            "validation identity changed");
    require(backend_calls == 0, "Public invoked the backend before rejecting invalid input");
    const nlohmann::json error = *result.error;
    require(error.size() == 6 && error.at("data").is_array() && error.at("causes").is_array(),
            "validation lost the six-field error contract");
}

void validate_before_backend()
{
    invalid(secrets::get(""), "get");
    invalid(secrets::resolve(""), "get");
    invalid(secrets::resolve_secure(""), "get");
    invalid(secrets::resolve_secure_session(""), "get_session");
    invalid(secrets::erase(""), "erase");
    invalid(secrets::erase_session(""), "erase_session");
    const auto set = secrets::set("", "");
    invalid(set, "set");
    require(set.error->causes.size() == 2 && set.error->causes[0].data.front().at("field") == "signature" &&
                set.error->causes[1].data.front().at("field") == "value",
            "validation cause order changed");
    invalid(secrets::set_session("", ""), "set_session");
    const auto nul = secrets::get(std::string("prefix\0suffix", 13));
    invalid(nul, "get");
    require(nul.error->data.front().at("offset") == 6 && nul.error->data.front().at("size") == 13,
            "NUL validation lost its original facts");
    invalid(secrets::set("fixture", ""), "set");
}

void forward_and_route()
{
    mode = backend_mode::success;
    const auto get = secrets::get("fixture");
    require(get.value && !get.error && *get.value == std::string("fixture\0bytes", 13) &&
                backend_calls == 1 && backend_operation == "get",
            "get routing or binary payload changed");
    const auto session = secrets::resolve_secure_session("fixture");
    require(session.value && !session.error && backend_operation == "get_session" &&
                session.value->view() == std::string_view("fixture\0bytes", 13),
            "session secure routing changed");
    require(secrets::set("fixture", std::string("value\0bytes", 11)).value.has_value() &&
                backend_operation == "set",
            "set rejected binary values");
    require(secrets::set_session("fixture", "value").value.has_value() && backend_operation == "set_session",
            "session set routing changed");
    require(secrets::erase("fixture").value.has_value() && backend_operation == "erase",
            "erase routing changed");
    require(secrets::erase_session("fixture").value.has_value() && backend_operation == "erase_session",
            "session erase routing changed");
    mode = backend_mode::failure;
    const auto error = secrets::resolve_secure_session("fixture");
    require(!error.value && error.error && nlohmann::json(*error.error) == nlohmann::json(original_error),
            "Public changed or flattened the complete backend error tree");
    const auto failed_write = secrets::set("fixture", "value");
    require(!failed_write.value && failed_write.error &&
                nlohmann::json(*failed_write.error) == nlohmann::json(original_error),
            "Public rewrote a backend write error");
    mode = backend_mode::exception;
    const auto thrown = secrets::get("fixture");
    require(!thrown.value && thrown.error && thrown.error->source == "secrets" &&
                thrown.error->operation == "get" && thrown.error->type == "exception" &&
                thrown.error->data.front().at("code") == static_cast<int>(std::errc::permission_denied) &&
                thrown.error->data.front().at("category") == std::generic_category().name(),
            "exception normalization lost its native facts");
    mode = backend_mode::unknown_exception;
    const auto unknown = secrets::erase("fixture");
    require(!unknown.value && unknown.error && unknown.error->operation == "erase" &&
                unknown.error->type == "unknown_exception",
            "unknown exception contract changed");
}

void memory_ownership()
{
    std::array<unsigned char, 32> bytes;
    bytes.fill(0x5a);
    secrets::detail::secure_zero(bytes.data(), bytes.size());
    for (const auto byte : bytes)
        require(byte == 0, "secure wipe left a nonzero byte");
    secrets::detail::secure_zero(nullptr, 0);
    std::string source("fixture\0bytes", 13);
    auto secure = secrets::secure_string_from(source);
    require(source.empty() && secure.value && !secure.error &&
                secure.value->view() == std::string_view("fixture\0bytes", 13),
            "secure transfer did not wipe its source");
    secrets::SecureString moved(std::move(*secure.value));
    require(secure.value->empty() && moved.size() == 13, "secure move lost ownership");
    secrets::SecureString assigned;
    assigned = std::move(moved);
    require(moved.empty() && assigned.size() == 13, "secure move assignment lost ownership");
    std::string empty;
    const auto rejected = secrets::secure_string_from(empty);
    require(!rejected.value && rejected.error && rejected.error->operation == "secure_string_from",
            "empty secure source was accepted");
}
} // namespace

// Test-owned backend replacements prove the production Public dispatcher owns
// validation. No Windows credential store is accessed by this executable.
namespace secrets::windows
{
SecretResult get_secret(const std::string&) { return read("get"); }
SecretResult get_session_secret(const std::string&) { return read("get_session"); }
SecretOperationResult set_secret(const std::string&, const std::string&) { return write("set"); }
SecretOperationResult set_session_secret(const std::string&, const std::string&)
{
    return write("set_session");
}
SecretOperationResult erase_secret(const std::string&) { return write("erase"); }
SecretOperationResult erase_session_secret(const std::string&) { return write("erase_session"); }
} // namespace secrets::windows

int main()
{
    static_assert(!std::is_copy_constructible_v<secrets::SecureString>);
    static_assert(std::is_nothrow_move_constructible_v<secrets::SecureString>);
    try
    {
        validate_before_backend();
        forward_and_route();
        memory_ownership();
        std::cout << "Secrets Public boundary, causal errors and secure ownership PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
