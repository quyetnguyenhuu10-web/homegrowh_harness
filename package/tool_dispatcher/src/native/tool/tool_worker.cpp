#include "tool_worker.h"

namespace tool_dispatcher::native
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
} // namespace tool_dispatcher::native
