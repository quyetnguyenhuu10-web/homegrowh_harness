#include <account_sandbox>
#include <Windows.h>

#include <iostream>
#include <stdexcept>
#include <string>

namespace
{
    void require(bool value, const char* message)
    {
        if (!value) throw std::runtime_error(message);
    }
}

int main()
{
    try
    {
        auto password = account_sandbox::provisioning::generate_password();
        require(password.size() == 68 && password.starts_with(L"Hh1!"),
            "Generated password has an invalid format");
        for (const wchar_t ch : password)
            require(ch >= 0x21 && ch <= 0x7e, "Generated password must be ASCII");
        if (!password.empty()) SecureZeroMemory(password.data(), password.size() * sizeof(wchar_t));

        // These operations must fail before touching Windows account state.
        bool rejected = false;
        try { (void)account_sandbox::provisioning::account_exists(L"bad/name"); }
        catch (const account_sandbox::ErrorException& error)
        {
            rejected = error.error().source == "account_sandbox" &&
                error.error().type == "invalid_argument";
        }
        require(rejected, "Invalid account name was not rejected");
        rejected = false;
        try { (void)account_sandbox::provisioning::ensure_local_account(L"bad/name", L"test"); }
        catch (const account_sandbox::ErrorException& error)
        {
            rejected = error.error().source == "account_sandbox" &&
                error.error().type == "invalid_argument";
        }
        require(rejected, "Invalid setup account name was not rejected");
        std::cout << "SETUP_PRIMITIVES_PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << "SETUP_PRIMITIVES_FAIL=" << error.what() << '\n';
        return 1;
    }
}
