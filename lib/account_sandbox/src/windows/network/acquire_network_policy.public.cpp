#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include "windows/identity/lookup_account_sid.h"
#include "windows/identity/current_token.h"
#include "windows/identity/token_user_sid.h"
#include "windows/identity/parse_sid.h"
#include "windows/resource.h"
#include "windows/network/filter.h"

#include <Windows.h>
#include <Aclapi.h>
#include <fwpmu.h>
#include <rpc.h>

#include <array>
#include <cstddef>
#include <cstdint>
#include <utility>

namespace account_sandbox
{
    namespace
    {
        constexpr std::array<const GUID*, 6> blocked_layers = {
            &FWPM_LAYER_ALE_AUTH_CONNECT_V4,
            &FWPM_LAYER_ALE_AUTH_CONNECT_V6,
            &FWPM_LAYER_ALE_AUTH_RECV_ACCEPT_V4,
            &FWPM_LAYER_ALE_AUTH_RECV_ACCEPT_V6,
            &FWPM_LAYER_ALE_AUTH_LISTEN_V4,
            &FWPM_LAYER_ALE_AUTH_LISTEN_V6,
        };

        [[nodiscard]] Error wfp_error(const char* operation, DWORD code)
        {
            return detail::native_error(operation, code, "wfp");
        }

        void require_wfp(const char* operation, DWORD code)
        {
            if (code != ERROR_SUCCESS)
                throw ErrorException(wfp_error(operation, code));
        }

        // WFP requires a self-relative SECURITY_DESCRIPTOR whose DACL grants
        // FWP_ACTRL_MATCH_FILTER to the intended user SID. This GRANT makes
        // the *condition* match; FWP_ACTION_BLOCK denies matching traffic.
        class user_condition final
        {
            detail::local_alloc acl_;
            detail::local_alloc descriptor_;
            FWP_BYTE_BLOB blob_{};
            FWPM_FILTER_CONDITION0 condition_{};
        public:
            explicit user_condition(PSID sid)
            {
                EXPLICIT_ACCESS_W access{};
                access.grfAccessPermissions = FWP_ACTRL_MATCH_FILTER;
                access.grfAccessMode = GRANT_ACCESS;
                access.grfInheritance = NO_INHERITANCE;
                BuildTrusteeWithSidW(&access.Trustee, sid);

                PACL raw_acl = nullptr;
                require_wfp("SetEntriesInAclW(network SID)", SetEntriesInAclW(
                    1, &access, nullptr, &raw_acl));
                acl_ = detail::local_alloc(raw_acl);

                SECURITY_DESCRIPTOR absolute{};
                if (!InitializeSecurityDescriptor(&absolute, SECURITY_DESCRIPTOR_REVISION))
                    detail::fail("InitializeSecurityDescriptor(network SID)");
                if (!SetSecurityDescriptorDacl(&absolute, TRUE, raw_acl, FALSE))
                    detail::fail("SetSecurityDescriptorDacl(network SID)");

                DWORD size = 0;
                if (MakeSelfRelativeSD(&absolute, nullptr, &size)
                    || GetLastError() != ERROR_INSUFFICIENT_BUFFER || size == 0)
                    detail::fail("MakeSelfRelativeSD(size)");

                descriptor_ = detail::local_alloc(LocalAlloc(LMEM_FIXED, size));
                if (!descriptor_) detail::fail("LocalAlloc(network descriptor)");
                if (!MakeSelfRelativeSD(&absolute, descriptor_.ptr, &size))
                    detail::fail("MakeSelfRelativeSD(network descriptor)");
                blob_.size = size;
                blob_.data = static_cast<UINT8*>(descriptor_.ptr);
                condition_.fieldKey = FWPM_CONDITION_ALE_USER_ID;
                condition_.matchType = FWP_MATCH_EQUAL;
                condition_.conditionValue.type = FWP_SECURITY_DESCRIPTOR_TYPE;
                condition_.conditionValue.sd = &blob_;
            }

            FWPM_FILTER_CONDITION0* get() noexcept { return &condition_; }
        };


    }

    Result<network_policy> acquire_network_policy(const account& identity, network_access access)
    {
        HANDLE engine = nullptr;
        bool transaction = false;
        try
        {
            if (access != network_access::none && access != network_access::internet_client)
                detail::invalid("Invalid network_access (expected none or internet_client)");
            const auto target_sid = detail::lookup_account_sid(identity.name, identity.domain);
            const detail::handle caller(detail::current_token());
            if (target_sid == detail::token_user_sid(caller.get()))
                detail::invalid("Network policy must not target the current host account");

            // No broad PERMIT filter: the machine's firewall and all existing
            // restrictions remain authoritative. The absence of our DENY is
            // equivalent to Sandbox V1's opt-in internetClient capability,
            // NOT a bypass of Windows Firewall.
            if (access == network_access::internet_client)
                return Result<network_policy>::success(network_policy{});

            detail::local_alloc sid(detail::parse_sid(target_sid));
            user_condition user(sid.ptr);

            FWPM_SESSION0 session{};
            session.displayData.name = const_cast<wchar_t*>(L"Homegrowh temporary account sandbox network policy");
            session.flags = FWPM_SESSION_FLAG_DYNAMIC;
            require_wfp("FwpmEngineOpen0(network)", FwpmEngineOpen0(
                nullptr, RPC_C_AUTHN_WINNT, nullptr, &session, &engine));

            require_wfp("FwpmTransactionBegin0(network)", FwpmTransactionBegin0(engine, 0));
            transaction = true;
            GUID key{};
            require_wfp("UuidCreate(network sublayer)", UuidCreate(&key));
            FWPM_SUBLAYER0 layer{};
            layer.subLayerKey = key;
            layer.displayData.name = const_cast<wchar_t*>(L"Homegrowh account sandbox network deny");
            layer.weight = 0xFFFF;
            require_wfp("FwpmSubLayerAdd0(network)", FwpmSubLayerAdd0(engine, &layer, nullptr));
            // The public operation owns the transaction and the entire filter
            // order. Every iteration invokes a single-purpose native operation.
            for (const auto* blocked_layer : blocked_layers)
                detail::add_network_block_filter(engine, key, *blocked_layer, user.get());
            require_wfp("FwpmTransactionCommit0(network)", FwpmTransactionCommit0(engine));
            transaction = false;
            return Result<network_policy>::success(network_policy{
                std::exchange(engine, nullptr)});
        }
        catch (const std::exception& error)
        {
            auto reported = detail::capture_error(error);
            if (transaction)
            {
                const auto code = FwpmTransactionAbort0(engine);
                if (code != ERROR_SUCCESS)
                    reported.causes.push_back(wfp_error("FwpmTransactionAbort0(network)", code));
            }
            if (engine)
            {
                const auto code = FwpmEngineClose0(engine);
                if (code != ERROR_SUCCESS)
                    reported.causes.push_back(wfp_error("FwpmEngineClose0(network)", code));
            }
            return Result<network_policy>::failure(std::move(reported));
        }
    }
}
