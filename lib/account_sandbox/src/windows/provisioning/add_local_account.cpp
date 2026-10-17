#include "add_local_account.h"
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
void add_local_account(const std::wstring& user_name, const std::wstring& password)
    {
                USER_INFO_1 info{};
                info.usri1_name = const_cast<LPWSTR>(user_name.c_str());
                info.usri1_password = const_cast<LPWSTR>(password.c_str());
                info.usri1_priv = USER_PRIV_USER;
                info.usri1_flags = UF_SCRIPT | UF_PASSWD_CANT_CHANGE;
                DWORD parameter = 0;
                const NET_API_STATUS status = NetUserAdd(nullptr, 1,
                    reinterpret_cast<LPBYTE>(&info), &parameter);
                if (status != NERR_Success) throw failure("NetUserAdd(sandbox account)", status);
    }
}
