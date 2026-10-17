#include "pseudo_console.h"
#include "error/error.shared_leaf.h"
#include <algorithm>
#include <chrono>
#include <functional>
#include <optional>
#include <utility>

namespace account_sandbox::detail
{
    namespace
    {
        struct pty_close_handle final
        {
            void operator()(void* value) const noexcept
            {
                if (value && value != INVALID_HANDLE_VALUE && !CloseHandle(value))
                    record_cleanup("CloseHandle", GetLastError());
            }
        };
        using pty_handle = std::unique_ptr<void, pty_close_handle>;

        struct pty_stop final
        {
            pty_handle event{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
            std::optional<std::stop_callback<std::function<void()>>> callback;
            explicit pty_stop(std::stop_token token)
            {
                if (!event) fail("CreateEventW(stdio stop)");
                callback.emplace(token, std::function<void()>([this] {
                    if (!SetEvent(event.get())) record_cleanup("SetEvent(stdio stop)", GetLastError());
                }));
            }
        };

        // Native overlapped transport for this one ConPTY's named endpoints.
        DWORD pty_pipe_transfer(HANDLE pipe, void* data, DWORD length, bool write, HANDLE stop_event)
        {
            pty_handle ready(CreateEventW(nullptr, TRUE, FALSE, nullptr));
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
    }

    class console_streams final
    {
        pty_handle named_input_, named_output_, input_write_, output_read_;
        pty_handle input_read_, output_write_;
        std::array<pty_handle, 2> done_;
        std::array<std::jthread, 2> pumps_;
        std::array<pty_handle, 2> thread_handles_;
        std::mutex mutex_;
        std::vector<Error> errors_;
        void input(std::stop_token) noexcept;
        void output(std::stop_token) noexcept;
        void record(const std::exception&) noexcept;
    public:
        console_streams(HANDLE, HANDLE);
        ~console_streams();
        HANDLE console_input() const { return input_read_.get(); }
        HANDLE console_output() const { return output_write_.get(); }
        void start();
        void attached();
        void finish(result&);
    };

    console_streams::console_streams(HANDLE input, HANDLE output)
    {
        const auto duplicate = [](HANDLE source) {
            HANDLE value = nullptr;
            if (!DuplicateHandle(GetCurrentProcess(), source, GetCurrentProcess(), &value, 0, FALSE, DUPLICATE_SAME_ACCESS))
                fail("DuplicateHandle(console stream)");
            return pty_handle(value);
        };
        named_input_ = duplicate(input);
        named_output_ = duplicate(output);
        HANDLE read = nullptr, write = nullptr;
        if (!CreatePipe(&read, &write, nullptr, 65536)) fail("CreatePipe(console input)");
        input_read_ = pty_handle(read); input_write_ = pty_handle(write);
        if (!CreatePipe(&read, &write, nullptr, 65536)) fail("CreatePipe(console output)");
        output_read_ = pty_handle(read); output_write_ = pty_handle(write);
        for (auto& event : done_) {
            event = pty_handle(CreateEventW(nullptr, TRUE, FALSE, nullptr));
            if (!event) fail("CreateEventW(console stream)");
        }
    }
    void console_streams::record(const std::exception& error) noexcept
    { try { std::lock_guard lock(mutex_); errors_.push_back(capture_error(error)); } catch (...) {} }
    void console_streams::start()
    {
        const auto track = [this](unsigned index) {
            HANDLE copy = nullptr;
            if (!DuplicateHandle(GetCurrentProcess(), GetCurrentThread(), GetCurrentProcess(),
                &copy, 0, FALSE, DUPLICATE_SAME_ACCESS)) {
                record(failure("DuplicateHandle(console pump thread)", GetLastError()));
            } else thread_handles_[index] = pty_handle(copy);
        };
        pumps_[0] = std::jthread([this, track](std::stop_token stop) { track(0); input(stop); });
        pumps_[1] = std::jthread([this, track](std::stop_token stop) { track(1); output(stop); });
    }
    void console_streams::attached()
    { input_read_ = pty_handle{}; output_write_ = pty_handle{}; }
    void console_streams::input(std::stop_token token) noexcept
    {
        try {
            pty_stop stop(token); std::array<char, 8192> bytes;
            while (!token.stop_requested()) {
                const auto count = pty_pipe_transfer(named_input_.get(), bytes.data(), static_cast<DWORD>(bytes.size()), false, stop.event.get());
                if (!count) break;
                DWORD position = 0;
                while (position < count && !token.stop_requested()) {
                    DWORD written = 0;
                    if (!WriteFile(input_write_.get(), bytes.data() + position, count - position, &written, nullptr)) {
                        const auto code = GetLastError();
                        if (code == ERROR_BROKEN_PIPE || (token.stop_requested() && code == ERROR_OPERATION_ABORTED)) break;
                        throw failure("WriteFile(console input)", code);
                    }
                    if (!written) invalid("Console input write made no progress");
                    position += written;
                }
            }
        } catch (const ErrorException& error) { if (!token.stop_requested() || error.error().type != "cancelled") record(error); }
        catch (const std::exception& error) { record(error); }
        input_write_ = pty_handle{};
        if (!SetEvent(done_[0].get())) record_cleanup("SetEvent(console input done)", GetLastError());
    }
    void console_streams::output(std::stop_token token) noexcept
    {
        try {
            pty_stop stop(token); std::array<char, 8192> bytes;
            while (!token.stop_requested()) {
                DWORD count = 0;
                if (!ReadFile(output_read_.get(), bytes.data(), static_cast<DWORD>(bytes.size()), &count, nullptr)) {
                    const auto code = GetLastError();
                    if (code == ERROR_BROKEN_PIPE || (token.stop_requested() && code == ERROR_OPERATION_ABORTED)) break;
                    throw failure("ReadFile(console output)", code);
                }
                if (!count) break;
                DWORD position = 0;
                while (position < count && !token.stop_requested()) {
                    const auto written = pty_pipe_transfer(named_output_.get(), bytes.data() + position, count - position, true, stop.event.get());
                    if (!written) invalid("Console output write made no progress");
                    position += written;
                }
            }
        } catch (const ErrorException& error) { if (!token.stop_requested() || error.error().type != "cancelled") record(error); }
        catch (const std::exception& error) { record(error); }
        named_output_ = pty_handle{};
        if (!SetEvent(done_[1].get())) record_cleanup("SetEvent(console output done)", GetLastError());
    }
    console_streams::~console_streams()
    {
        attached();
        for (auto& pump : pumps_) pump.request_stop();
        for (unsigned i = 0; i < pumps_.size(); ++i) {
            if (!pumps_[i].joinable()) continue;
            while (WaitForSingleObject(done_[i].get(), 0) == WAIT_TIMEOUT) {
                BOOL pending = FALSE;
                if (!thread_handles_[i] || !GetThreadIOPendingFlag(thread_handles_[i].get(), &pending)) {
                    record_cleanup("GetThreadIOPendingFlag(console stream)", GetLastError()); break;
                }
                if (pending) {
                    if (!CancelSynchronousIo(thread_handles_[i].get()) && GetLastError() != ERROR_NOT_FOUND)
                        record_cleanup("CancelSynchronousIo(console stream)", GetLastError());
                }
                const auto wait = WaitForSingleObject(done_[i].get(), 1);
                if (wait == WAIT_FAILED) { record_cleanup("WaitForSingleObject(console stream)", GetLastError()); break; }
            }
            pumps_[i].join();
        }
    }
    void console_streams::finish(result& output)
    {
        std::lock_guard lock(mutex_);
        if (errors_.empty()) return;
        if (output.error) errors_.insert(errors_.begin(), std::move(*output.error));
        output.error = Error{"account_sandbox", "console_streams", "io_error", "Console stream relay failed", {}, std::move(errors_)};
        output.message = output.error->message;
    }

    namespace
    {
        bool transfer(HANDLE pipe, void* data, DWORD bytes, bool write, HANDLE stopped)
        {
            auto* cursor = static_cast<char*>(data);
            while (bytes) {
                const auto count = pty_pipe_transfer(pipe, cursor, bytes, write, stopped);
                if (!count) { if (write) invalid("PTY control write made no progress"); return false; }
                cursor += count; bytes -= count;
            }
            return true;
        }
    }
    pseudo_console::pseudo_console(HANDLE input, HANDLE output, HANDLE control,
        std::uint16_t columns, std::uint16_t rows)
        : streams_(std::make_unique<console_streams>(input, output)), control_(control)
    {
        const HRESULT hr = CreatePseudoConsole({static_cast<SHORT>(columns), static_cast<SHORT>(rows)},
            streams_->console_input(), streams_->console_output(), 0, &console_);
        if (FAILED(hr)) throw ErrorException(native_error("CreatePseudoConsole", static_cast<DWORD>(hr), "hresult"));
        try { streams_->start(); controller_ = std::jthread([this](std::stop_token token) { this->control(token); }); }
        catch (...) { ClosePseudoConsole(console_); console_ = nullptr; throw; }
    }
    pseudo_console::~pseudo_console()
    {
        controller_.request_stop();
        if (controller_.joinable()) controller_.join();
        if (console_) ClosePseudoConsole(console_);
        if (job_ && !CloseHandle(job_)) record_cleanup("CloseHandle(PTY job)", GetLastError());
    }
    void pseudo_console::attached() { streams_->attached(); }
    void pseudo_console::bind_job(HANDLE job)
    {
        HANDLE duplicate = nullptr;
        if (!DuplicateHandle(GetCurrentProcess(), job, GetCurrentProcess(), &duplicate,
            JOB_OBJECT_TERMINATE, FALSE, 0)) fail("DuplicateHandle(PTY job)");
        job_ = duplicate;
    }
    void pseudo_console::announce(DWORD pid) noexcept
    {
        try {
            pty_stop stopped({});
            if (!transfer(control_, &pid, sizeof(pid), true, stopped.event.get())) invalid("PTY startup acknowledgement was truncated");
        } catch (const std::exception& error) { std::lock_guard lock(mutex_); errors_.push_back(capture_error(error)); }
    }
    void pseudo_console::control(std::stop_token token) noexcept
    {
        try {
            pty_stop stopped(token);
            while (!token.stop_requested()) {
                std::array<std::uint32_t, 3> frame{};
                if (!transfer(control_, frame.data(), sizeof(frame), false, stopped.event.get())) break;
                HRESULT hr = S_OK;
                if (frame[0] == static_cast<std::uint32_t>(terminal_control_kind::resize)) {
                    if (!frame[1] || !frame[2] || frame[1] > 32767 || frame[2] > 32767)
                        invalid("Invalid PTY resize frame");
                    hr = ResizePseudoConsole(console_,
                        {static_cast<SHORT>(frame[1]), static_cast<SHORT>(frame[2])});
                } else if (frame[0] == static_cast<std::uint32_t>(terminal_control_kind::kill)) {
                    if (frame[1] || frame[2] || !job_) invalid("Invalid PTY kill frame or missing owned job");
                    { std::lock_guard lock(mutex_); kill_pending_ = true; }
                    if (!TerminateJobObject(job_, 1)) hr = HRESULT_FROM_WIN32(GetLastError());
                    else { std::lock_guard lock(mutex_); kill_completed_ = true; }
                } else invalid("Unknown PTY control action");
                auto wire = static_cast<std::uint32_t>(hr);
                if (!transfer(control_, &wire, sizeof(wire), true, stopped.event.get())) break;
                if (frame[0] == static_cast<std::uint32_t>(terminal_control_kind::kill)) {
                    { std::lock_guard lock(mutex_); kill_ack_sent_ = true; }
                    control_wake_.notify_all();
                    break;
                }
            }
        } catch (const ErrorException& error) {
            if (!token.stop_requested() || error.error().type != "cancelled") {
                std::lock_guard lock(mutex_); errors_.push_back(error.error());
            }
        } catch (const std::exception& error) { std::lock_guard lock(mutex_); errors_.push_back(capture_error(error)); }
    }
    void pseudo_console::finish(result& output)
    {
        // TerminateJobObject makes the child wait complete immediately. Keep
        // the control pipe alive long enough to acknowledge that explicit kill
        // before the normal result-drain shutdown requests stop.
        {
            std::unique_lock lock(mutex_);
            if (kill_pending_ && !kill_ack_sent_)
                control_wake_.wait_for(lock, std::chrono::seconds(2),
                    [&] { return kill_ack_sent_; });
        }
        controller_.request_stop();
        if (controller_.joinable()) controller_.join();
        std::lock_guard lock(mutex_);
        if (!errors_.empty()) {
            if (output.error) errors_.insert(errors_.begin(), std::move(*output.error));
            output.error = Error{"account_sandbox", "pseudo_console", "control_error", "PTY control failed", {}, std::move(errors_)};
            output.message = output.error->message;
        }
        streams_->finish(output);
    }
    bool pseudo_console::kill_acknowledged()
    {
        std::lock_guard lock(mutex_);
        return kill_completed_ && kill_ack_sent_;
    }
}
