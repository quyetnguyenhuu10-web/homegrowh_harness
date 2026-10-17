#include "account_exists_operation.h"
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
bool account_exists_operation(const std::wstring& user_name)
        {
            LPBYTE buffer = nullptr;
            const NET_API_STATUS status = NetUserGetInfo(nullptr, user_name.c_str(), 1, &buffer);
            if (buffer) record_cleanup("NetApiBufferFree(user info)", NetApiBufferFree(buffer), "netapi");
            if (status == NERR_UserNotFound) return false;
            if (status != NERR_Success) throw failure("NetUserGetInfo", status);
            return true;
        }
}
