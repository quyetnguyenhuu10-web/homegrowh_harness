#include "pseudo_console.h"
#include "stdio_io.h"
#include <chrono>
namespace account_sandbox::detail
{
    namespace
    {
        bool transfer(HANDLE pipe, void* data, DWORD bytes, bool write, HANDLE stopped)
        {
            auto* cursor = static_cast<char*>(data);
            while (bytes) {
                const auto count = pipe_transfer(pipe, cursor, bytes, write, stopped);
                if (!count) { if (write) invalid("PTY control write made no progress"); return false; }
                cursor += count; bytes -= count;
            }
            return true;
        }
    }
    pseudo_console::pseudo_console(const child_stdio& stdio, std::uint16_t columns, std::uint16_t rows)
        : streams_(stdio), control_(stdio.handles[3].get())
    {
        const HRESULT hr = CreatePseudoConsole({static_cast<SHORT>(columns), static_cast<SHORT>(rows)},
            streams_.console_input(), streams_.console_output(), 0, &console_);
        if (FAILED(hr)) throw ErrorException(native_error("CreatePseudoConsole", static_cast<DWORD>(hr), "hresult"));
        try { streams_.start(); controller_ = std::jthread([this](std::stop_token token) { control(token); }); }
        catch (...) { ClosePseudoConsole(console_); console_ = nullptr; throw; }
    }
    pseudo_console::~pseudo_console()
    {
        controller_.request_stop();
        if (controller_.joinable()) controller_.join();
        if (console_) ClosePseudoConsole(console_);
        if (job_ && !CloseHandle(job_)) record_cleanup("CloseHandle(PTY job)", GetLastError());
    }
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
            io_stop stopped({});
            if (!transfer(control_, &pid, sizeof(pid), true, stopped.event.get())) invalid("PTY startup acknowledgement was truncated");
        } catch (const std::exception& error) { std::lock_guard lock(mutex_); errors_.push_back(capture_error(error)); }
    }
    void pseudo_console::control(std::stop_token token) noexcept
    {
        try {
            io_stop stopped(token);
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
        streams_.finish(output);
    }
}
