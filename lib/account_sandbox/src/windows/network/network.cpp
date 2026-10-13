#include <account_sandbox>
#include "error/error.h"
#include "windows/identity/identity.h"
#include "windows/resource.h"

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

        void add_block_filters(HANDLE engine, const GUID& sublayer, user_condition& user)
        {
            for (const auto* layer : blocked_layers)
            {
                FWPM_FILTER0 filter{};
                filter.displayData.name = const_cast<wchar_t*>(L"Homegrowh account network deny");
                filter.displayData.description = const_cast<wchar_t*>(
                    L"Temporary network block scoped to a dedicated sandbox account SID");
                filter.layerKey = *layer;
                filter.subLayerKey = sublayer;
                filter.action.type = FWP_ACTION_BLOCK;
                filter.weight.type = FWP_EMPTY;
                filter.numFilterConditions = 1;
                filter.filterCondition = user.get();
                require_wfp("FwpmFilterAdd0(network SID block)", FwpmFilterAdd0(
                    engine, &filter, nullptr, nullptr));
            }
        }
    }

    network_policy::~network_policy() noexcept
    {
        if (!engine_) return;
        const auto code = FwpmEngineClose0(static_cast<HANDLE>(engine_));
        detail::record_cleanup("FwpmEngineClose0(network)", code, "wfp");
        engine_ = nullptr;
    }

    network_policy::network_policy(network_policy&& other) noexcept
        : engine_(std::exchange(other.engine_, nullptr)) {}

    network_policy& network_policy::operator=(network_policy&& other) noexcept
    {
        if (this == &other) return *this;
        if (engine_)
        {
            const auto code = FwpmEngineClose0(static_cast<HANDLE>(engine_));
            detail::record_cleanup("FwpmEngineClose0(network move)", code, "wfp");
        }
        engine_ = std::exchange(other.engine_, nullptr);
        return *this;
    }

    Result<void> network_policy::close() noexcept
    {
        if (!engine_) return Result<void>::success();
        const auto code = FwpmEngineClose0(static_cast<HANDLE>(
            std::exchange(engine_, nullptr)));
        if (code != ERROR_SUCCESS)
            return Result<void>::failure(wfp_error("FwpmEngineClose0(network)", code));
        return Result<void>::success();
    }

    Result<network_policy> acquire_network_policy(const account& identity, network_access access)
    {
        HANDLE engine = nullptr;
        bool transaction = false;
        try
        {
            if (access != network_access::none && access != network_access::internet_client)
                detail::invalid("Invalid network_access (expected none or internet_client)");
            const auto target_sid = detail::lookup_account_sid(identity);
            const auto caller = detail::current_token();
            if (target_sid == detail::token_user_sid(caller.get()))
                detail::invalid("Network policy must not target the current host account");

            // No broad PERMIT filter: the machine's firewall and all existing
            // restrictions remain authoritative. The absence of our DENY is
            // equivalent to Sandbox V1's opt-in internetClient capability,
            // NOT a bypass of Windows Firewall.
            if (access == network_access::internet_client)
                return Result<network_policy>::success(network_policy{});

            auto sid = detail::parse_sid(target_sid);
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
            add_block_filters(engine, key, user);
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
