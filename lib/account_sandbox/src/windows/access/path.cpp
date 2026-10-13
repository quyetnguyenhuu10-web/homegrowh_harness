#include "path.h"
#include "error/error.h"

namespace account_sandbox::detail
{
    namespace
    {
        [[noreturn]] void reject_alias(const std::filesystem::path& path, const char* message,
            const BY_HANDLE_FILE_INFORMATION& metadata)
        {
            const auto bytes = path.u8string();
            throw ErrorException({"account_sandbox", "validate_path", "invalid_argument", message,
                {{{"api", "GetFileInformationByHandle"}, {"path", std::string(bytes.begin(), bytes.end())},
                  {"attributes", metadata.dwFileAttributes}, {"link_count", metadata.nNumberOfLinks},
                  {"volume_serial", metadata.dwVolumeSerialNumber},
                  {"file_index_high", metadata.nFileIndexHigh}, {"file_index_low", metadata.nFileIndexLow}}}, {}});
        }
    }
    inspected_path::inspected_path(const std::filesystem::path& selected, bool directory, inspection_scope scope)
    {
        if (!selected.is_absolute()) invalid("Security paths must be absolute", selected);
        const auto normalized = selected.lexically_normal();
        std::vector<std::filesystem::path> components;
        if (scope == inspection_scope::object_only) components.push_back(normalized);
        else
        {
            std::filesystem::path component;
            for (const auto& part : normalized)
            {
                component /= part;
                if (component != normalized.root_name() && !part.empty()) components.push_back(component);
            }
        }
        for (const auto& component : components)
        {
            // Access zero is sufficient for native identity/attribute queries.
            // Do not require directory read rights on traversal-only ancestors
            // of an explicitly granted runtime (e.g. a private user profile).
            handle opened(CreateFileW(component.c_str(), 0,
                FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_OVERLAPPED, nullptr));
            if (!opened) fail("CreateFileW(inspect path component)", component);
            BY_HANDLE_FILE_INFORMATION metadata{};
            if (!GetFileInformationByHandle(opened.get(), &metadata))
                fail("GetFileInformationByHandle(path component)", component);
            if (metadata.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)
                reject_alias(component, "Security paths must not contain reparse points", metadata);
            if (component == normalized)
            {
                const bool is_directory = (metadata.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
                if (is_directory != directory) invalid("Security path has an unexpected object type", component);
                if (!is_directory && metadata.nNumberOfLinks > 1)
                    reject_alias(component, "Security files must not have multiple hard links", metadata);
            }
            anchors_.push_back(std::move(opened));
        }
        // object_only consumes canonical names prepared and pinned by the
        // trusted parent before account logon. The child account need not
        // open private ancestor directories merely to launch a granted runtime.
        canonical = scope == inspection_scope::components ? std::filesystem::canonical(normalized) : normalized;
    }
    bool contains_path(const std::filesystem::path& root, const std::filesystem::path& candidate)
    {
        auto base = root.native();
        auto value = candidate.native();
        while (base.size() > root.root_path().native().size() && base.back() == L'\\') base.pop_back();
        if (value.size() < base.size()) return false;
        const int compare = CompareStringOrdinal(base.data(), static_cast<int>(base.size()),
            value.data(), static_cast<int>(base.size()), TRUE);
        if (!compare) fail("CompareStringOrdinal(security path)");
        return compare == CSTR_EQUAL &&
            (base.size() == value.size() || base.back() == L'\\' || value[base.size()] == L'\\');
    }
}
