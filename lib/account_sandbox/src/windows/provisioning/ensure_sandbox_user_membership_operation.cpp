#include "ensure_sandbox_user_membership_operation.h"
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
void ensure_sandbox_user_membership_operation(const std::wstring& group_name,
        const std::wstring& user_name)
    {
        if (group_name.empty() || user_name.empty())
            invalid("Empty local group or sandbox user");
        LOCALGROUP_MEMBERS_INFO_3 member{};
        member.lgrmi3_domainandname = const_cast<LPWSTR>(user_name.c_str());
        const NET_API_STATUS status = NetLocalGroupAddMembers(nullptr,
            group_name.c_str(), 3, reinterpret_cast<LPBYTE>(&member), 1);
        if (status != NERR_Success && status != ERROR_MEMBER_IN_ALIAS)
            throw failure("NetLocalGroupAddMembers", status);
    }
}
