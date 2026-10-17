#include "stdio_io.h"
#include <functional>

namespace account_sandbox::detail
{
    io_stop::io_stop(std::stop_token token) : event(CreateEventW(nullptr, TRUE, FALSE, nullptr))
    {
        if (!event) fail("CreateEventW(stdio stop)");
        callback.emplace(token, std::function<void()>([this] {
            if (!SetEvent(event.get())) record_cleanup("SetEvent(stdio stop)", GetLastError());
        }));
    }
    DWORD pipe_transfer(HANDLE pipe, void* data, DWORD length, bool write, HANDLE stop_event)
    {
        stdio_event ready(CreateEventW(nullptr, TRUE, FALSE, nullptr));
        if (!ready) fail("CreateEventW(stdio transfer)");
        OVERLAPPED operation{}; operation.hEvent = ready.get();
        DWORD transferred = 0;
        const BOOL completed = write ? WriteFile(pipe, data, length, &transferred, &operation)
                                     : ReadFile(pipe, data, length, &transferred, &operation);
        if (completed) return transferred;
        const auto code = GetLastError();
        if (!write && (code == ERROR_BROKEN_PIPE || code == ERROR_HANDLE_EOF)) return 0;
        if (code != ERROR_IO_PENDING) throw failure(write ? "WriteFile(stdio)" : "ReadFile(stdio)", code);
        const HANDLE events[]{ready.get(), stop_event};
        const auto waited = WaitForMultipleObjects(2, events, FALSE, INFINITE);
        if (waited != WAIT_OBJECT_0)
        {
            const DWORD wait_error = waited == WAIT_FAILED ? GetLastError() : ERROR_SUCCESS;
            if (!CancelIoEx(pipe, &operation))
            {
                const auto cancel_error = GetLastError();
                if (cancel_error != ERROR_NOT_FOUND) record_cleanup("CancelIoEx(stdio)", cancel_error);
            }
            if (!GetOverlappedResult(pipe, &operation, &transferred, TRUE))
            {
                const auto result_error = GetLastError();
                if (result_error != ERROR_OPERATION_ABORTED && result_error != ERROR_BROKEN_PIPE)
                    throw failure("GetOverlappedResult(cancelled stdio)", result_error);
            }
            if (wait_error) throw failure("WaitForMultipleObjects(stdio)", wait_error);
            throw ErrorException({"account_sandbox", "stdio", "cancelled", "Stdio operation cancelled",
                {{{"api", write ? "WriteFile" : "ReadFile"}, {"wait_result", waited}}}, {}});
        }
        if (!GetOverlappedResult(pipe, &operation, &transferred, FALSE))
        {
            const auto result_error = GetLastError();
            if (!write && (result_error == ERROR_BROKEN_PIPE || result_error == ERROR_HANDLE_EOF)) return 0;
            throw failure("GetOverlappedResult(stdio)", result_error);
        }
        return transferred;
    }
    bool connect_pipe(HANDLE pipe, HANDLE process, DWORD process_id, DWORD timeout, HANDLE stop_event)
    {
        stdio_event ready(CreateEventW(nullptr, TRUE, FALSE, nullptr));
        if (!ready) fail("CreateEventW(stdio connect)");
        OVERLAPPED operation{}; operation.hEvent = ready.get();
        if (!ConnectNamedPipe(pipe, &operation))
        {
            const auto code = GetLastError();
            if (code != ERROR_PIPE_CONNECTED)
            {
                if (code != ERROR_IO_PENDING) throw failure("ConnectNamedPipe(stdio)", code);
                const HANDLE events[]{ready.get(), process, stop_event};
                const auto waited = WaitForMultipleObjects(3, events, FALSE, timeout);
                if (waited != WAIT_OBJECT_0)
                {
                    const auto wait_error = waited == WAIT_FAILED ? GetLastError() : waited;
                    if (!CancelIoEx(pipe, &operation) && GetLastError() != ERROR_NOT_FOUND)
                        record_cleanup("CancelIoEx(stdio connect)", GetLastError());
                    DWORD count = 0;
                    if (!GetOverlappedResult(pipe, &operation, &count, TRUE) && GetLastError() != ERROR_OPERATION_ABORTED)
                        record_cleanup("GetOverlappedResult(stdio connect cancellation)", GetLastError());
                    throw ErrorException(native_error("WaitForMultipleObjects(stdio connect)", wait_error,
                        waited == WAIT_FAILED ? "win32" : "wait_status"));
                }
                DWORD count = 0;
                if (!GetOverlappedResult(pipe, &operation, &count, FALSE)) fail("GetOverlappedResult(stdio connect)");
            }
        }
        ULONG client = 0;
        if (!GetNamedPipeClientProcessId(pipe, &client)) fail("GetNamedPipeClientProcessId");
        if (client != process_id) throw ErrorException({"account_sandbox", "connect_stdio", "identity_error",
            "Stdio client is not the trusted runner", {{{"expected_pid", process_id}, {"client_pid", client}}}, {}});
        return true;
    }
}
