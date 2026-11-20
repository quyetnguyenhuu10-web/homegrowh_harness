#pragma once

#include <secrets>

#include <string>

namespace secrets::windows
{
// Internal storage operations: credential.public.cpp owns generic input
// validation; native size/UTF-8 checks and OS error capture stay here.
SecretResult get_secret(const std::string& signature);
SecretResult get_session_secret(const std::string& signature);

SecretOperationResult set_secret(const std::string& signature, const std::string& value);
SecretOperationResult set_session_secret(const std::string& signature, const std::string& value);

SecretOperationResult erase_secret(const std::string& signature);
SecretOperationResult erase_session_secret(const std::string& signature);
} // namespace secrets::windows
