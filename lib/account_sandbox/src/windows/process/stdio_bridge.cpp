#include "stdio_bridge.h"
#include "error/error.shared_leaf.h"
#include <Sddl.h>
#include <array>
#include <functional>
#include <limits>

namespace account_sandbox::detail
{
    namespace
    {
        struct bridge_local_free final
        {
            void operator()(void* value) const noexcept
            {
                if (value && LocalFree(value)) record_cleanup("LocalFree", GetLastError());
            }
        };
        // Stdio's overlapped transfer and cancel lifecycle is owned by this
        // bridge; no stream worker needs another leaf's implementation.
        struct bridge_stop final
        {
            bridge_handle event{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
            std::optional<std::stop_callback<std::function<void()>>> callback;
            explicit bridge_stop(std::stop_token token)
            {
                if (!event) fail("CreateEventW(stdio stop)");
                callback.emplace(token, std::function<void()>([this] {
                    if (!SetEvent(event.get())) record_cleanup("SetEvent(stdio stop)", GetLastError());
                }));
            }
        };

        DWORD bridge_transfer(HANDLE pipe, void* data, DWORD length, bool write, HANDLE stop_event)
        {
            bridge_handle ready(CreateEventW(nullptr, TRUE, FALSE, nullptr));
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

        void bridge_connect(HANDLE pipe, HANDLE process, DWORD process_id, DWORD timeout, HANDLE stop_event)
        {
            bridge_handle ready(CreateEventW(nullptr, TRUE, FALSE, nullptr));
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
        }
    }

    stdio_bridge::stdio_bridge(const native_request& request, const std::wstring& host,
        const std::wstring& user, const std::wstring& id)
        : request_(request), failed(CreateEventW(nullptr, TRUE, FALSE, nullptr))
    {
        if (!failed) fail("CreateEventW(stdio failure)");
        const auto sddl = L"D:P(A;;GA;;;SY)(A;;GA;;;" + host + L")(A;;GRGW;;;" + user + L")";
        PSECURITY_DESCRIPTOR raw = nullptr;
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &raw, nullptr))
            fail("ConvertStringSecurityDescriptorToSecurityDescriptorW(stdio)");
        std::unique_ptr<void, bridge_local_free> descriptor(raw);
        SECURITY_ATTRIBUTES security{sizeof(security), raw, FALSE};
        for (unsigned i = 0; i < (request_.terminal && request_.terminal->size.columns ? 4u : 3u); ++i)
        {
            ready_[i] = bridge_handle(CreateEventW(nullptr, TRUE, FALSE, nullptr));
            done_[i] = bridge_handle(CreateEventW(nullptr, TRUE, FALSE, nullptr));
            if (!ready_[i] || !done_[i]) fail("CreateEventW(stdio pump)");
            names[i] = L"\\\\.\\pipe\\HhSandbox." + id + L"." + std::to_wstring(i);
            pipes_[i] = bridge_handle(CreateNamedPipeW(names[i].c_str(),
                (i == 0 ? PIPE_ACCESS_OUTBOUND : i == 3 ? PIPE_ACCESS_DUPLEX : PIPE_ACCESS_INBOUND) | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
                PIPE_TYPE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, 1, 65536, 65536, 0, &security));
            if (!pipes_[i] || pipes_[i].get() == INVALID_HANDLE_VALUE) fail("CreateNamedPipeW(stdio)");
        }
    }
    stdio_bridge::~stdio_bridge()
    {
        try { stop_input(); } catch (const std::exception& error) { add_error(error); }
        for (auto& pump : pumps_) { pump.request_stop(); if (pump.joinable()) pump.join(); }
    }
    void stdio_bridge::add_error(const std::exception& error) noexcept
    {
        try { std::lock_guard lock(mutex_); errors_.push_back(capture_error(error)); } catch (...) {}
        if (!SetEvent(failed.get())) record_cleanup("SetEvent(stdio failure)", GetLastError());
    }
    void stdio_bridge::start(HANDLE process, DWORD pid)
    {
        bridge_stop stop(request_.stop_token);
        for (unsigned i = 0; i < (request_.terminal && request_.terminal->size.columns ? 4u : 3u); ++i)
        {
            bridge_connect(pipes_[i].get(), process, pid, request_.startup_timeout_ms, stop.event.get());
            pumps_[i] = std::jthread([this, i](std::stop_token token) {
                HANDLE owned = nullptr;
                if (!DuplicateHandle(GetCurrentProcess(), GetCurrentThread(), GetCurrentProcess(),
                    &owned, 0, FALSE, DUPLICATE_SAME_ACCESS)) {
                    const failure error("DuplicateHandle(stdio thread)", GetLastError()); add_error(error);
                } else thread_handles_[i] = bridge_handle(owned);
                if (!SetEvent(ready_[i].get())) record_cleanup("SetEvent(stdio ready)", GetLastError());
                if (owned) { if (i == 0) write_input(token); else if (i == 3) control_terminal(token); else read_output(i, token); }
                if (!SetEvent(done_[i].get())) record_cleanup("SetEvent(stdio done)", GetLastError());
            });
            const auto waited = WaitForSingleObject(ready_[i].get(), request_.startup_timeout_ms);
            if (waited != WAIT_OBJECT_0)
                throw ErrorException(native_error("WaitForSingleObject(stdio ready)",
                    waited == WAIT_FAILED ? GetLastError() : waited,
                    waited == WAIT_FAILED ? "win32" : "wait_status"));
        }
    }
    void stdio_bridge::write_input(std::stop_token token) noexcept
    {
        try
        {
            bridge_stop stop(token);
            const auto write = [&](const std::string& text) {
                std::size_t position = 0;
                while (position < text.size() && !token.stop_requested())
                {
                    const auto size = static_cast<DWORD>((std::min)(text.size() - position,
                        static_cast<std::size_t>((std::numeric_limits<DWORD>::max)())));
                    const auto count = bridge_transfer(pipes_[0].get(), const_cast<char*>(text.data() + position), size, true, stop.event.get());
                    if (!count) invalid("Stdio write made no progress");
                    position += count;
                }
            };
            write(request_.stdin_data);
            while (!token.stop_requested() && request_.stdin_source.read)
            {
                auto frame = request_.stdin_source.read(request_.stdin_source.context, token);
                if (frame.error) throw ErrorException(std::move(*frame.error));
                if (!frame.value) invalid("Input callback returned no value or error");
                if (!*frame.value) break;
                write(**frame.value);
            }
            if (!token.stop_requested())
            {
                flushing_ = true;
                if (!token.stop_requested() && !FlushFileBuffers(pipes_[0].get()))
                {
                    const auto code = GetLastError();
                    if (code != ERROR_BROKEN_PIPE && !(token.stop_requested() && code == ERROR_OPERATION_ABORTED))
                        throw failure("FlushFileBuffers(stdio input)", code);
                }
                flushing_ = false;
            }
        }
        catch (const ErrorException& error) { if (!token.stop_requested() || error.error().type != "cancelled") add_error(error); }
        catch (const std::exception& error) { add_error(error); }
        // Closing the server reports EOF. DisconnectNamedPipe reports
        // ERROR_PIPE_NOT_CONNECTED, which libuv exposes as a read EPIPE.
        pipes_[0] = bridge_handle{};
    }
    void stdio_bridge::read_output(unsigned index, std::stop_token token) noexcept
    {
        try
        {
            bridge_stop stop(token);
            std::array<char, 8192> buffer{};
            while (!token.stop_requested())
            {
                const auto size = bridge_transfer(pipes_[index].get(), buffer.data(), static_cast<DWORD>(buffer.size()), false, stop.event.get());
                if (!size) break;
                const std::string_view chunk(buffer.data(), size);
                const auto& sink = index == 1 ? request_.stdout_sink : request_.stderr_sink;
                if (sink.write)
                {
                    auto consumed = sink.write(sink.context, chunk);
                    if (consumed.error) throw ErrorException(std::move(*consumed.error));
                    if (!consumed) invalid("Output callback returned no value or error");
                }
                else (index == 1 ? stdout_ : stderr_).append(chunk);
            }
        }
        catch (const ErrorException& error) { if (!token.stop_requested() || error.error().type != "cancelled") add_error(error); }
        catch (const std::exception& error) { add_error(error); }
    }
    void stdio_bridge::control_terminal(std::stop_token token) noexcept
    {
        try {
            bridge_stop stopped(token);
            const auto transfer = [&](void* data, DWORD bytes, bool write) {
                auto* cursor = static_cast<char*>(data);
                while (bytes) {
                    const auto count = bridge_transfer(pipes_[3].get(), cursor, bytes, write, stopped.event.get());
                    if (!count) invalid("PTY control pipe closed during a frame");
                    cursor += count; bytes -= count;
                }
            };
            DWORD pid = 0;
            transfer(&pid, sizeof(pid), false);
            const auto& terminal = *request_.terminal;
            if (terminal.started.write) {
                auto notified = terminal.started.write(terminal.started.context, pid);
                if (notified.error) throw ErrorException(std::move(*notified.error));
                if (!notified) invalid("PTY startup callback returned no value or error");
            }
            while (!token.stop_requested() && terminal.control_source.read) {
                auto instruction = terminal.control_source.read(terminal.control_source.context, token);
                if (instruction.error) throw ErrorException(std::move(*instruction.error));
                if (!instruction.value) invalid("PTY control callback returned no value or error");
                if (!*instruction.value) break;
                const auto& control = **instruction.value;
                std::array<std::uint32_t, 3> frame{static_cast<std::uint32_t>(control.kind),
                    control.size.columns, control.size.rows};
                transfer(frame.data(), sizeof(frame), true);
                std::uint32_t hr = 0;
                transfer(&hr, sizeof(hr), false);
                auto status = static_cast<LONG>(hr) < 0
                    ? Result<void>::failure(native_error(control.kind == terminal_control_kind::kill
                        ? "TerminateJobObject" : "ResizePseudoConsole", hr, "hresult"))
                    : Result<void>::success();
                if (terminal.control_sink.write) {
                    auto delivered = terminal.control_sink.write(terminal.control_sink.context, std::move(status));
                    if (delivered.error) throw ErrorException(std::move(*delivered.error));
                    if (!delivered) invalid("PTY control sink returned no value or error");
                } else if (status.error) throw ErrorException(std::move(*status.error));
            }
        } catch (const ErrorException& error) {
            if (!token.stop_requested() || error.error().type != "cancelled") add_error(error);
        } catch (const std::exception& error) { add_error(error); }
    }
    void stdio_bridge::stop_input()
    {
        auto& pump = pumps_[0];
        pump.request_stop();
        if (!pump.joinable()) return;
        while (WaitForSingleObject(done_[0].get(), 0) == WAIT_TIMEOUT && flushing_)
        {
            BOOL pending = FALSE;
            if (!GetThreadIOPendingFlag(thread_handles_[0].get(), &pending)) fail("GetThreadIOPendingFlag(stdio input)");
            if (pending)
            {
                if (!CancelSynchronousIo(thread_handles_[0].get()) && GetLastError() != ERROR_NOT_FOUND)
                    fail("CancelSynchronousIo(stdio input flush)");
                break;
            }
            const auto waited = WaitForSingleObject(done_[0].get(), 1);
            if (waited == WAIT_FAILED) fail("WaitForSingleObject(stdio input thread)");
        }
        pump.join();
    }
    void stdio_bridge::finish(result& output, bool cancel)
    {
        stop_input();
        pumps_[3].request_stop();
        for (unsigned i = 1; i < pumps_.size(); ++i)
        {
            if (!pumps_[i].joinable()) continue;
            const auto waited = cancel ? WAIT_TIMEOUT : WaitForSingleObject(done_[i].get(), request_.drain_timeout_ms);
            if (waited != WAIT_OBJECT_0)
            {
                if (!cancel) {
                    const auto code = waited == WAIT_FAILED ? GetLastError() : waited;
                    std::lock_guard lock(mutex_);
                    errors_.push_back(native_error("WaitForSingleObject(stdio drain)", code,
                        waited == WAIT_FAILED ? "win32" : "wait_status"));
                }
                pumps_[i].request_stop();
            }
            pumps_[i].join();
        }
        output.stdout_text = std::move(stdout_); output.stderr_text = std::move(stderr_);
        if (!errors_.empty())
        {
            if (output.error) errors_.insert(errors_.begin(), std::move(*output.error));
            output.error = Error{"account_sandbox", "stdio", "stream_error", "Process stdio failed", {}, std::move(errors_)};
            output.message = output.error->message;
        }
    }
}
