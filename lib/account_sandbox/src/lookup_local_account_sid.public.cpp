#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include "windows/resource.h"
#include "windows/identity/lookup_account_sid.h"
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
        std::wstring lookup_local_account_sid(const std::wstring& username)
        {
            account local;
            local.name = username;
            return error_boundary([&]{ return lookup_account_sid(local.name, local.domain); });
        }

    }
}
