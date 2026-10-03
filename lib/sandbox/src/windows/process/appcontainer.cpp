#ifndef NOMINMAX
#define NOMINMAX
#endif

#include "appcontainer.h"
#include "../../error/error_schema.h"

#include <Sddl.h>
#include <UserEnv.h>

#include <array>
#include <cstdint>
#include <string>
#include <system_error>

namespace sandbox::detail::process::windows
{
    namespace
    {
        constexpr wchar_t appcontainer_name[] =
            L"HomegrowphHarness.ToolSandbox";

        Error hresult_error(const char* action, HRESULT result)
        {
            Error error = sandbox::detail::make_error(
                action,
                "system_error",
                "HRESULT failure",
                {{"code", static_cast<std::int64_t>(result)},
                 {"category", "hresult"},
                 {"api", action}});
            if (HRESULT_FACILITY(result) == FACILITY_WIN32)
            {
                const DWORD code = HRESULT_CODE(result);
                error.message = std::error_code(
                    static_cast<int>(code), std::system_category()).message();
                error.data.front()["win32_code"] = code;
            }
            return error;
        }

        Result<unique_sid> create_or_derive_appcontainer_sid()
        {
            PSID raw_sid = nullptr;
            HRESULT result = CreateAppContainerProfile(
                appcontainer_name,
                appcontainer_name,
                L"HomegrowphHarness tool sandbox",
                nullptr,
                0,
                &raw_sid);
            const char* api = "CreateAppContainerProfile";

            if (result == HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS))
            {
                api = "DeriveAppContainerSidFromAppContainerName";
                result = DeriveAppContainerSidFromAppContainerName(
                    appcontainer_name,
                    &raw_sid);
            }
            if (FAILED(result))
                return Result<unique_sid>::failure(hresult_error(api, result));
            unique_sid sid(raw_sid);
            return Result<unique_sid>::success(std::move(sid));
        }
    }

    Result<void> appcontainer_security::initialize(
        const std::vector<bound_permission>& permissions,
        network_access network)
    {
        auto appcontainer_sid = create_or_derive_appcontainer_sid();
        if (appcontainer_sid.error)
            return Result<void>::failure(std::move(*appcontainer_sid.error));
        appcontainer_sid_ = std::move(*appcontainer_sid.value);

        capability_sid_storage_.reserve(permissions.size());
        capabilities_.reserve(
            permissions.size()
            + (network == network_access::internet_client ? 1u : 0u));

        for (const bound_permission& permission : permissions)
        {
            PSID raw_sid = nullptr;
            if (!ConvertStringSidToSidW(permission.sid.c_str(), &raw_sid))
            {
                return Result<void>::failure(sandbox::detail::make_native_error(
                    "ConvertStringSidToSidW", GetLastError()));
            }

            capability_sid_storage_.emplace_back(raw_sid);
            capabilities_.push_back({
                raw_sid,
                SE_GROUP_ENABLED,
            });
        }

        if (network == network_access::internet_client)
        {
            DWORD size = SECURITY_MAX_SID_SIZE;
            capability_buffer_storage_.emplace_back(size);
            auto& buffer = capability_buffer_storage_.back();
            PSID sid = buffer.data();
            if (!CreateWellKnownSid(
                    WinCapabilityInternetClientSid,
                    nullptr,
                    sid,
                    &size))
            {
                return Result<void>::failure(sandbox::detail::make_native_error(
                    "CreateWellKnownSid(internetClient)", GetLastError()));
            }
            buffer.resize(size);
            capabilities_.push_back({sid, SE_GROUP_ENABLED});
        }

        security_.AppContainerSid = appcontainer_sid_.get();
        security_.Capabilities = capabilities_.empty()
            ? nullptr
            : capabilities_.data();
        security_.CapabilityCount = static_cast<DWORD>(capabilities_.size());
        security_.Reserved = 0;
        return Result<void>::success();
    }

    Result<void> appcontainer_security::apply(
        LPPROC_THREAD_ATTRIBUTE_LIST attributes) const
    {
        if (!UpdateProcThreadAttribute(
                attributes,
                0,
                PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
                const_cast<SECURITY_CAPABILITIES*>(&security_),
                sizeof(security_),
                nullptr,
                nullptr))
        {
            return Result<void>::failure(sandbox::detail::make_native_error(
                "UpdateProcThreadAttribute(SECURITY_CAPABILITIES)",
                GetLastError()));
        }
        return Result<void>::success();
    }
}
