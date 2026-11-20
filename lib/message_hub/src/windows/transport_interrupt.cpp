#include "transport_interrupt.h"
namespace message_hub::detail::windows
{
Status transport_interrupt(std::thread&, Native native)
{
    if (!is_valid_pipe(native))
        return Status::success(true);
    if (!CancelIoEx(native, nullptr))
    {
        auto code = GetLastError();
        if (code != ERROR_NOT_FOUND)
            return Status::failure(system_failure("interrupt", "CancelIoEx", code));
    }
    return Status::success(true);
}
} // namespace message_hub::detail::windows
