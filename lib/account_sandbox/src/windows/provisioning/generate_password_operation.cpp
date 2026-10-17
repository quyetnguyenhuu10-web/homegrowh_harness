#include "generate_password_operation.h"
#include "error/error.shared_leaf.h"
#include <Windows.h>
#include <Aclapi.h>
#include <Sddl.h>
#include <lm.h>
#include <bcrypt.h>
#include <array>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

namespace account_sandbox::provisioning::steps
{
    using namespace account_sandbox::detail;
std::wstring generate_password_operation()
    {
        return error_boundary([&] {
            std::array<unsigned char, 32> bytes{};
            const auto status = BCryptGenRandom(nullptr, bytes.data(),
                static_cast<ULONG>(bytes.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG);
            if (!BCRYPT_SUCCESS(status)) nt_fail("BCryptGenRandom(setup password)", status);
            constexpr wchar_t hex[] = L"0123456789abcdef";
            std::wstring password = L"Hh1!";
            for (const auto byte : bytes)
            {
                password.push_back(hex[byte >> 4]);
                password.push_back(hex[byte & 15]);
            }
            SecureZeroMemory(bytes.data(), bytes.size());
            return password;
        });
    }
}
