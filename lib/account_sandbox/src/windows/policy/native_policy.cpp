#include "native_policy.h"
#include "error/error.shared_leaf.h"

namespace account_sandbox::detail
{
    struct security_environment_state
    {
        using create_fn = HRESULT(WINAPI*)(const void*, DWORD, DWORD, HANDLE*);
        using close_fn = void(WINAPI*)(HANDLE);
        HMODULE module = nullptr;
        HANDLE environment = nullptr;
        close_fn close = nullptr;
        ~security_environment_state()
        {
            // Creation flag zero never requests terminate-on-close.
            if (environment && close) close(environment);
            if (module && !FreeLibrary(module)) record_cleanup("FreeLibrary(processmodel)", GetLastError());
        }
    };
    security_environment::security_environment(const std::vector<std::byte>& specification,
        const std::filesystem::path& workspace)
        : state_(std::make_unique<security_environment_state>())
    {
        state_->module = LoadLibraryExW(L"processmodel.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!state_->module) fail("LoadLibraryExW(processmodel.dll)");
        auto create = reinterpret_cast<security_environment_state::create_fn>(
            GetProcAddress(state_->module, "CreateProcessSecurityEnvironment"));
        if (!create) fail("GetProcAddress(CreateProcessSecurityEnvironment)");
        state_->close = reinterpret_cast<security_environment_state::close_fn>(
            GetProcAddress(state_->module, "CloseProcessSecurityEnvironment"));
        if (!state_->close) fail("GetProcAddress(CloseProcessSecurityEnvironment)");
        const HRESULT status = create(specification.data(), static_cast<DWORD>(specification.size()),
            0, &state_->environment);
        if (FAILED(status)) throw ErrorException(native_error("CreateProcessSecurityEnvironment",
            static_cast<std::uint32_t>(status), "hresult", workspace));
        if (!state_->environment) invalid("CreateProcessSecurityEnvironment returned a null handle");
    }
    security_environment::~security_environment() = default;
    HANDLE security_environment::get() const noexcept { return state_->environment; }
}
