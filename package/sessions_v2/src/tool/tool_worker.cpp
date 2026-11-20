#include "tool_worker.h"

namespace sessions_v2::detail
{
// Native worker resource teardown is a single leaf-owned operation. It owns
// stopping, waking, and joining its thread independently of process policy.
ToolWorker::~ToolWorker() { cancel(); }

void ToolWorker::cancel() noexcept
{
    process_.request_stop();
    wake_.notify_all();
    if (process_.joinable()) process_.join();
}
} // namespace sessions_v2::detail
