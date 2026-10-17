#include "require_elevated_operation.h"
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
    namespace {
struct owned_handle
        {
            HANDLE value = INVALID_HANDLE_VALUE;
            explicit owned_handle(HANDLE h) : value(h) {}
            owned_handle(const owned_handle&) = delete;
            owned_handle& operator=(const owned_handle&) = delete;
            ~owned_handle()
            {
                if (value && value != INVALID_HANDLE_VALUE && !CloseHandle(value)) record_cleanup("CloseHandle(provisioning)", GetLastError());
            }
        };

    }
void require_elevated_operation()
    {
        error_boundary([&] {
            HANDLE token = nullptr;
            if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token))
                fail("OpenProcessToken(account setup)");
            owned_handle current(token);
            TOKEN_ELEVATION elevation{};
            DWORD count = 0;
            if (!GetTokenInformation(token, TokenElevation, &elevation,
                sizeof(elevation), &count))
                fail("GetTokenInformation(TokenElevation)");
            if (!elevation.TokenIsElevated)
                invalid("Sandbox account setup requires an elevated Administrator process");
        });
    }
}
