#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include "windows/resource.h"
#include "windows/identity/current_token.h"
#include "windows/identity/new_restriction_sid.h"
#include "windows/identity/token_user_sid.h"
#include <Sddl.h>
#include <Aclapi.h>
#include <bcrypt.h>
#include <array>
#include <fstream>
#include <sstream>
#include <iomanip>
#include <cstring>
#include <memory>
#include <vector>
#include "windows/access/workspace_access.h"
#include "windows/access/fixture_deny_write.h"
#include "windows/process/arguments.h"
#include "windows/process/local_token_probe.spawn.support_public.h"

namespace account_sandbox
{
using namespace detail;
    namespace testing
    {
        result local_token_probe(const std::filesystem::path& workspace,
            const std::filesystem::path& executable, const std::vector<std::wstring>& arguments,
            token_diagnostic_mode mode, const std::filesystem::path& deny_write_fixture)
        {
            cleanup_scope cleanup;
            result output;
            {
            try
            {
                handle original(current_token());
                const auto sid = new_restriction_sid();
                workspace_access access(workspace, token_user_sid(original.get()), sid, true, false);
                std::unique_ptr<fixture_deny_write> denied;
                if (!deny_write_fixture.empty())
                    denied = std::make_unique<fixture_deny_write>(workspace,
                        deny_write_fixture, sid);
                // Explicit test switch: NEVER used by the separate-account
                // runner. Isolate Windows low-integrity launch failures.
                const bool skip_low = GetEnvironmentVariableW(
                    L"HH_ACCOUNT_SANDBOX_TEST_SKIP_LOW", nullptr, 0) != 0;
                output = spawn_with_restricted_token(original.get(), sid, workspace,
                    executable, arguments, 15000, !skip_low, mode);
            }
            catch (const std::exception& e) { output = error_result(e); }
            }
            return cleanup.finish(std::move(output));
        }
    }
}
