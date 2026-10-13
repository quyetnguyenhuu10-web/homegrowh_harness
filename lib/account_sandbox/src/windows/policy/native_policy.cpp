#include "native_policy.h"
#include "error/error.h"
#include "windows/resource.h"
#include "windows/access/path.h"

namespace account_sandbox::detail
{
    struct security_environment_state
    {
        using create_fn = HRESULT(WINAPI*)(const void*, DWORD, DWORD, HANDLE*);
        using close_fn = void(WINAPI*)(HANDLE);
        HMODULE module = nullptr;
        HANDLE environment = nullptr;
        close_fn close = nullptr;
        std::vector<std::unique_ptr<inspected_path>> paths;
        ~security_environment_state()
        {
            // Creation flag zero never requests terminate-on-close.
            if (environment && close) close(environment);
            if (module && !FreeLibrary(module)) record_cleanup("FreeLibrary(processmodel)", GetLastError());
        }
    };
    security_environment::security_environment(const std::filesystem::path& workspace,
        const std::vector<std::filesystem::path>& read_only,
        const std::vector<std::filesystem::path>& carveouts, inspection_scope scope,
        network_access network)
        : state_(std::make_unique<security_environment_state>())
    {
        if (workspace.empty() || !workspace.is_absolute() || workspace == workspace.root_path())
            invalid("Native writable workspace must be an absolute directory below the volume root", workspace);
        std::vector<std::filesystem::path> reads;
        auto writable = std::make_unique<inspected_path>(workspace, true, scope);
        // Deliberately no writable-tree scan. PSEC denies creation of outside
        // hardlinks/junctions, but pre-existing hardlinks are NOT protected in
        // this version: an in-workspace alias can write an outside NTFS file.
        state_->paths.push_back(std::move(writable));
        for (const auto& selected : read_only)
        {
            if (!selected.is_absolute()) invalid("Read-only grants must be absolute", selected);
            auto inspected = std::make_unique<inspected_path>(selected, std::filesystem::is_directory(selected), scope);
            if (inspected->canonical == workspace) invalid("Workspace cannot also be a read-only grant", selected);
            reads.push_back(inspected->canonical);
            state_->paths.push_back(std::move(inspected));
        }
        for (const auto& selected : carveouts)
        {
            if (!selected.is_absolute()) invalid("Read-only carveouts must be absolute", selected);
            auto inspected = std::make_unique<inspected_path>(selected, std::filesystem::is_directory(selected), scope);
            const auto canonical = inspected->canonical;
            if (canonical == workspace) invalid("Cannot deny writes to the workspace root", selected);
            reads.push_back(canonical);
            state_->paths.push_back(std::move(inspected));
        }
        state_->module = LoadLibraryExW(L"processmodel.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!state_->module) fail("LoadLibraryExW(processmodel.dll)");
        auto create = reinterpret_cast<security_environment_state::create_fn>(
            GetProcAddress(state_->module, "CreateProcessSecurityEnvironment"));
        if (!create) fail("GetProcAddress(CreateProcessSecurityEnvironment)");
        state_->close = reinterpret_cast<security_environment_state::close_fn>(
            GetProcAddress(state_->module, "CloseProcessSecurityEnvironment"));
        if (!state_->close) fail("GetProcAddress(CloseProcessSecurityEnvironment)");
        const auto specification = filesystem_specification(workspace, reads, network);
        const HRESULT status = create(specification.data(), static_cast<DWORD>(specification.size()),
            0, &state_->environment);
        if (FAILED(status)) throw ErrorException(native_error("CreateProcessSecurityEnvironment",
            static_cast<std::uint32_t>(status), "hresult", workspace));
        if (!state_->environment) invalid("CreateProcessSecurityEnvironment returned a null handle");
    }
    security_environment::~security_environment() = default;
    HANDLE security_environment::get() const noexcept { return state_->environment; }
}
