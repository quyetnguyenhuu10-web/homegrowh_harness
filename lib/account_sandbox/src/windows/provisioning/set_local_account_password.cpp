#include "set_local_account_password.h"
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
void set_local_account_password(const std::wstring& user_name, const std::wstring& new_password)
    {
            USER_INFO_1003 info{};
            info.usri1003_password = const_cast<LPWSTR>(new_password.c_str());
            DWORD parameter = 0;
            const NET_API_STATUS status = NetUserSetInfo(nullptr, user_name.c_str(), 1003,
                reinterpret_cast<LPBYTE>(&info), &parameter);
            if (status != NERR_Success) throw failure("NetUserSetInfo(sandbox account password)", status);
    }
}
