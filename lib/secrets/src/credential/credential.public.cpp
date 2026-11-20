#include <secrets>
#include "error/error.shared_leaf.h"
#if defined(_WIN32)
#include "validation.h"
#endif

#include <utility>

#if defined(_WIN32)
#include "platform/windows/credential/windows_credential.h"
namespace secrets
{
namespace platform_router = windows;
}
#elif defined(__linux__)
#include "platform/linux/credential/credential.linux.support_public.h"
namespace secrets
{
namespace platform_router = linux;
}
#else
#error "Unsupported operating system"
#endif

namespace secrets
{
SecretResult get(const std::string& signature)
{
    return detail::guard<std::string>("get",
                                      [&]
                                      {
#if defined(_WIN32)
                                          auto validated = detail::validate_inputs("get", signature);
                                          if (validated.error)
                                              return SecretResult::failure(std::move(*validated.error));
#endif
                                          return platform_router::get_secret(signature);
                                      });
}

SecretResult resolve(const std::string& signature) { return get(signature); }

SecureSecretResult resolve_secure(const std::string& signature)
{
    SecretResult result = get(signature);
    if (result.error)
        return SecureSecretResult::failure(std::move(*result.error));
    return secure_string_from(*result.value);
}

SecureSecretResult resolve_secure_session(const std::string& signature)
{
    return detail::guard<SecureString>(
        "resolve_secure_session",
        [&]
        {
#if defined(_WIN32)
            // Preserve the former native get_session validation exception identity,
            // not the outer resolve_secure_session operation's exception identity.
            auto validated = detail::guard<std::monostate>(
                "get_session", [&] { return detail::validate_inputs("get_session", signature); });
            if (validated.error)
                return SecureSecretResult::failure(std::move(*validated.error));
#endif
            SecretResult result = platform_router::get_session_secret(signature);
            if (result.error)
                return SecureSecretResult::failure(std::move(*result.error));
            return secure_string_from(*result.value);
        });
}

SecretOperationResult set(const std::string& signature, const std::string& value)
{
    return detail::guard<std::monostate>("set",
                                         [&]
                                         {
#if defined(_WIN32)
                                             auto validated =
                                                 detail::validate_inputs("set", signature, &value);
                                             if (validated.error)
                                                 return validated;
#endif
                                             return platform_router::set_secret(signature, value);
                                         });
}

SecretOperationResult set_session(const std::string& signature, const std::string& value)
{
    return detail::guard<std::monostate>("set_session",
                                         [&]
                                         {
#if defined(_WIN32)
                                             auto validated =
                                                 detail::validate_inputs("set_session", signature, &value);
                                             if (validated.error)
                                                 return validated;
#endif
                                             return platform_router::set_session_secret(signature, value);
                                         });
}

SecretOperationResult erase(const std::string& signature)
{
    return detail::guard<std::monostate>("erase",
                                         [&]
                                         {
#if defined(_WIN32)
                                             auto validated = detail::validate_inputs("erase", signature);
                                             if (validated.error)
                                                 return validated;
#endif
                                             return platform_router::erase_secret(signature);
                                         });
}

SecretOperationResult erase_session(const std::string& signature)
{
    return detail::guard<std::monostate>("erase_session",
                                         [&]
                                         {
#if defined(_WIN32)
                                             auto validated =
                                                 detail::validate_inputs("erase_session", signature);
                                             if (validated.error)
                                                 return validated;
#endif
                                             return platform_router::erase_session_secret(signature);
                                         });
}
} // namespace secrets
