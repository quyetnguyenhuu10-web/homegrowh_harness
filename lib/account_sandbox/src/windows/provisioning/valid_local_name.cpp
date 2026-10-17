#include "valid_local_name.h"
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
void valid_local_name(const std::wstring& name)
        {
            if (name.empty() || name.size() > 20 ||
                name.find_first_of(L"\\/[]:;|=,+*?<>\"@") != std::wstring::npos)
                invalid("Invalid local sandbox account name");
        }
}
