#include "console_streams.h"
#include "stdio_io.h"

namespace account_sandbox::detail
{
    console_streams::console_streams(const child_stdio& stdio)
    {
        const auto duplicate = [](HANDLE source) {
            HANDLE value = nullptr;
            if (!DuplicateHandle(GetCurrentProcess(), source, GetCurrentProcess(), &value, 0, FALSE, DUPLICATE_SAME_ACCESS))
                fail("DuplicateHandle(console stream)");
            return handle(value);
        };
        named_input_ = duplicate(stdio.handles[0].get());
        named_output_ = duplicate(stdio.handles[1].get());
        HANDLE read = nullptr, write = nullptr;
        if (!CreatePipe(&read, &write, nullptr, 65536)) fail("CreatePipe(console input)");
        input_read_ = handle(read); input_write_ = handle(write);
        if (!CreatePipe(&read, &write, nullptr, 65536)) fail("CreatePipe(console output)");
        output_read_ = handle(read); output_write_ = handle(write);
        for (auto& event : done_) {
            event = handle(CreateEventW(nullptr, TRUE, FALSE, nullptr));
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
            } else thread_handles_[index] = handle(copy);
        };
        pumps_[0] = std::jthread([this, track](std::stop_token stop) { track(0); input(stop); });
        pumps_[1] = std::jthread([this, track](std::stop_token stop) { track(1); output(stop); });
    }
    void console_streams::attached()
    { input_read_ = handle{}; output_write_ = handle{}; }
    void console_streams::input(std::stop_token token) noexcept
    {
        try {
            io_stop stop(token); std::array<char, 8192> bytes;
            while (!token.stop_requested()) {
                const auto count = pipe_transfer(named_input_.get(), bytes.data(), static_cast<DWORD>(bytes.size()), false, stop.event.get());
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
        input_write_ = handle{};
        if (!SetEvent(done_[0].get())) record_cleanup("SetEvent(console input done)", GetLastError());
    }
    void console_streams::output(std::stop_token token) noexcept
    {
        try {
            io_stop stop(token); std::array<char, 8192> bytes;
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
                    const auto written = pipe_transfer(named_output_.get(), bytes.data() + position, count - position, true, stop.event.get());
                    if (!written) invalid("Console output write made no progress");
                    position += written;
                }
            }
        } catch (const ErrorException& error) { if (!token.stop_requested() || error.error().type != "cancelled") record(error); }
        catch (const std::exception& error) { record(error); }
        named_output_ = handle{};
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
}
