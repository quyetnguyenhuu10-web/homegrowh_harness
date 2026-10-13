#include <account_sandbox>
#include "error/error.h"
#include "windows/resource.h"
#include "windows/identity/identity.h"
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
#include "windows/process/launch.h"
#include "windows/process/native_launch.h"

namespace account_sandbox
{
using namespace detail;
    namespace testing
    {
        result native_filesystem_probe(const std::filesystem::path& workspace,
            const std::filesystem::path& executable, const std::vector<std::wstring>& arguments,
            const std::vector<std::filesystem::path>& read_only_paths,
            const std::vector<std::filesystem::path>& deny_write_paths, std::uint32_t timeout_ms)
        {
            cleanup_scope cleanup;
            return cleanup.finish(spawn_native(workspace, executable, arguments,
                read_only_paths, deny_write_paths, timeout_ms));
        }
        std::vector<std::wstring> roundtrip_runner_arguments(
            const std::filesystem::path& workspace,
            const std::vector<std::wstring>& args)
        {
            return error_boundary([&] {
            auto token = current_token();
            const auto user_sid = token_user_sid(token.get());
            runner_argument_file payload(workspace, user_sid, user_sid, args);
            return read_runner_arguments(workspace, payload.path);
            });
        }

        std::wstring lookup_local_account_sid(const std::wstring& username)
        {
            account local;
            local.name = username;
            return error_boundary([&]{ return lookup_account_sid(local); });
        }

        static result local_token_probe_operation(const std::filesystem::path& workspace,
            const std::filesystem::path& executable, const std::vector<std::wstring>& args,
            token_diagnostic_mode mode, const std::filesystem::path& deny_write_fixture)
        {
            try
            {
                auto original = current_token();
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
                return spawn_with_restricted_token(original.get(), sid, workspace,
                    executable, args, 15000, !skip_low, mode);
            }
            catch (const std::exception& e) { return error_result(e); }
        }
        result local_token_probe(const std::filesystem::path& workspace,
            const std::filesystem::path& executable, const std::vector<std::wstring>& arguments,
            token_diagnostic_mode mode, const std::filesystem::path& deny_write_fixture)
        {
            cleanup_scope cleanup;
            return cleanup.finish(local_token_probe_operation(workspace, executable,
                arguments, mode, deny_write_fixture));
        }
    }
}
