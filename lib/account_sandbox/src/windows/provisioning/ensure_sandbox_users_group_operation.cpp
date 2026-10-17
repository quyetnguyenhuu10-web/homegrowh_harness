#include "ensure_sandbox_users_group_operation.h"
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
void ensure_sandbox_users_group_operation(const std::wstring& group_name)
    {
        if (group_name.empty()) invalid("Empty sandbox group");
        LOCALGROUP_INFO_1 info{};
        info.lgrpi1_name = const_cast<LPWSTR>(group_name.c_str());
        info.lgrpi1_comment = const_cast<LPWSTR>(L"Homegrowh isolated sandbox accounts");
        DWORD parameter = 0;
        const NET_API_STATUS status = NetLocalGroupAdd(nullptr, 1,
            reinterpret_cast<LPBYTE>(&info), &parameter);
        if (status != NERR_Success && status != NERR_GroupExists && status != ERROR_ALIAS_EXISTS)
            throw failure("NetLocalGroupAdd", status);
    }
}
