#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include "windows/resource.h"
#include "windows/identity/current_token.h"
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

namespace account_sandbox
{
using namespace detail;
    namespace testing
    {
        std::vector<std::wstring> roundtrip_runner_arguments(
            const std::filesystem::path& workspace,
            const std::vector<std::wstring>& args)
        {
            return error_boundary([&] {
            handle token(current_token());
            const auto user_sid = token_user_sid(token.get());
            runner_argument_file payload(workspace, user_sid, user_sid, args);
            return read_runner_arguments(workspace, payload.path);
            });
        }

    }
}
