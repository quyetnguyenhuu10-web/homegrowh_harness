#include "streams.h"
#include <algorithm>
#include <limits>
namespace tool_runtime::detail::process
{
    namespace
    {
        void read_all(const std::atomic<bool>& stopped, unique_handle handle, std::string& output, std::optional<Error>& error,
            std::string_view stream, std::size_t max_output_bytes, bool& truncated)
        {
            try
            {
                std::array<char, 8192> buffer{};
                while (!stopped)
                {
                    DWORD read = 0;
                    if (!ReadFile(static_cast<HANDLE>(handle.get()), buffer.data(),
                            static_cast<DWORD>(buffer.size()), &read, nullptr))
                    {
                        const DWORD code = GetLastError();
                        if (code != ERROR_BROKEN_PIPE)
                            error = win32_error("read_process_output", "ReadFile", code,
                                {{"stream", stream}, {"bytes_read", output.size()}});
                        return;
                    }
                    if (read == 0)
                        return;
                    output.append(buffer.data(), read);
                    if (max_output_bytes != 0 && output.size() > max_output_bytes)
                    {
                        output.erase(0, output.size() - max_output_bytes);
                        truncated = true;
                    }
                }
            }
            catch (...)
            {
                error = current_exception_error("read_process_output");
            }
        }

        void write_all(const std::atomic<bool>& stopped, unique_handle handle, const std::string& input, std::optional<Error>& error)
        {
            try
            {
                std::size_t offset = 0;
                while (!stopped && offset < input.size())
                {
                    const DWORD remaining = static_cast<DWORD>((std::min)(
                        input.size() - offset, static_cast<std::size_t>((std::numeric_limits<DWORD>::max)())));
                    DWORD written = 0;
                    if (!WriteFile(static_cast<HANDLE>(handle.get()), input.data() + offset,
                            remaining, &written, nullptr))
                    {
                        const DWORD code = GetLastError();
                        error = win32_error("write_process_input", "WriteFile", code, {{"bytes_written", offset}});
                        return;
                    }
                    if (written == 0)
                    {
                        error = make_error("write_process_input", "io_error", "WriteFile made no progress",
                            {{"api", "WriteFile"}, {"bytes_written", offset}, {"bytes_remaining", remaining}});
                        return;
                    }
                    offset += written;
                }
            }
            catch (...)
            {
                error = current_exception_error("write_process_input");
            }
        }

    }
    stream_pumps::stream_pumps(std::array<std::optional<Error>, 3>& errors) : errors_(errors)
    {
        for (unsigned i = 0; i < done_.size(); ++i) {
            done_[i] = unique_handle(CreateEventW(nullptr, TRUE, FALSE, nullptr), handle_closer{&close_errors_[i]});
            if (!done_[i]) throw std::system_error(static_cast<int>(GetLastError()), std::system_category(), "CreateEventW(process stream)");
        }
    }
    void stream_pumps::start(unique_handle&& input, unique_handle&& output, unique_handle&& error,
        const std::string& stdin_data, result& result, std::size_t limit)
    {
        start(0, [this, pipe = std::move(input), &stdin_data]() mutable {
            write_all(stopped_, std::move(pipe), stdin_data, errors_[0]);
        });
        start(1, [this, pipe = std::move(output), &result, limit]() mutable {
            read_all(stopped_, std::move(pipe), result.stdout_text, errors_[1], "stdout", limit, result.stdout_truncated);
        });
        start(2, [this, pipe = std::move(error), &result, limit]() mutable {
            read_all(stopped_, std::move(pipe), result.stderr_text, errors_[2], "stderr", limit, result.stderr_truncated);
        });
    }
    void stream_pumps::cancel(unsigned i) noexcept
    {
        if (!threads_[i].joinable()) return;
        try {
            for (;;) {
                const auto waited = WaitForSingleObject(static_cast<HANDLE>(done_[i].get()), 0);
                if (waited == WAIT_OBJECT_0) break;
                if (waited == WAIT_FAILED) { append_error(errors_[i], win32_error("cancel_process_io", "WaitForSingleObject", GetLastError())); break; }
                BOOL pending = FALSE;
                if (!GetThreadIOPendingFlag(threads_[i].native_handle(), &pending)) {
                    append_error(errors_[i], win32_error("cancel_process_io", "GetThreadIOPendingFlag", GetLastError())); break;
                }
                if (pending) {
                    if (!CancelSynchronousIo(threads_[i].native_handle())) {
                        const auto code = GetLastError();
                        if (code != ERROR_NOT_FOUND) append_error(errors_[i], win32_error("cancel_process_io", "CancelSynchronousIo", code));
                    }
                    break;
                }
                const auto finished = WaitForSingleObject(static_cast<HANDLE>(done_[i].get()), 1);
                if (finished == WAIT_OBJECT_0) break;
                if (finished == WAIT_FAILED) { append_error(errors_[i], win32_error("cancel_process_io", "WaitForSingleObject", GetLastError())); break; }
            }
        } catch (...) { append_error(errors_[i], current_exception_error("cancel_process_io")); }
    }
    stream_pumps::~stream_pumps()
    {
        if (cancel_) { stopped_ = true; for (unsigned i = 0; i < threads_.size(); ++i) cancel(i); }
        for (auto& thread : threads_) if (thread.joinable()) thread.join();
        for (unsigned i = 0; i < done_.size(); ++i) {
            done_[i].reset();
            if (close_errors_[i]) append_error(errors_[i], win32_error("close_process_io", "CloseHandle", close_errors_[i]));
        }
    }
}
