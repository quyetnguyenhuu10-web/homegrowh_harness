#include "locked_file.rollback.support_public.h"

#if defined(_WIN32)
#include "windows/native_write.h"
#else
#include "linux/native_write.h"
#endif

#include <utility>

namespace file_lock::detail
{
    OperationResult rollback(NativeHandle& file, const std::string& original, bool& dirty)
    {
        auto written = native_write(file, original);
        if (!written)
            return OperationResult::failure(Error{"file_lock", "restore", "dependency_error",
                "Restoring original file bytes failed", {}, {std::move(*written.error)}});
        dirty = false;
        return OperationResult::success({});
    }
}
