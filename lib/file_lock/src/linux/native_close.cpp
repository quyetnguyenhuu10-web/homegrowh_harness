#include "native_close.h"
#include "../error.shared_leaf.h"

#include <cerrno>
#include <unistd.h>
#include <system_error>

namespace file_lock::detail::linux
{
    OperationResult native_close(NativeHandle& file)
    {
        const int fd = file.fd;
        file.fd = -1;
        if (::close(fd) != 0)
        {
            const int code = errno;
            return OperationResult::failure(system_error("close", "close", code,
                std::error_code(code, std::generic_category()).message(), file.path, "generic"));
        }
        return OperationResult::success({});
    }
}
