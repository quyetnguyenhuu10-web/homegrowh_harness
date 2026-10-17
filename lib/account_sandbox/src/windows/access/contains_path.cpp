#include "contains_path.h"
#include "error/error.shared_leaf.h"
namespace account_sandbox::detail
{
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
