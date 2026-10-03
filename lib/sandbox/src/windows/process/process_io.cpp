#include "process_internal.h"

#include "../../error/error_schema.h"
#include "../../process/stream_io.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <cstddef>
#include <limits>
#include <system_error>
#include <vector>

namespace sandbox::detail::process::windows
{
    joining_thread::~joining_thread()
    {
        if (thread_.joinable())
        {
            if (input_stop_ != nullptr) input_stop_->request_stop();
            if (job_ != nullptr && !TerminateJobObject(job_, ERROR_PROCESS_ABORTED)
                && cleanup_error_ != nullptr && *cleanup_error_ == ERROR_SUCCESS)
                *cleanup_error_ = GetLastError();
            thread_.join();
        }
    }

    void joining_thread::join()
    {
        if (thread_.joinable())
            thread_.join();
    }

    void joining_thread::protect_on_unwind(std::stop_source& source, HANDLE job, DWORD& error) noexcept
    {
        input_stop_ = &source;
        job_ = job;
        cleanup_error_ = &error;
    }

    namespace
    {
        void remember_io_error(
            sandbox::detail::io_failure<DWORD>& destination,
            DWORD error) noexcept
        {
            if (error == ERROR_SUCCESS || error == ERROR_BROKEN_PIPE)
                return;
            destination.store(error, std::memory_order_relaxed);
        }

        std::optional<Error> observed_io_error(
            const char* operation,
            const sandbox::detail::io_failure<DWORD>& source)
        {
            return source.observe(operation, std::system_category());
        }
    }

    std::optional<Error> collect_io_errors(
        const sandbox::detail::io_failure<DWORD>& stdin_error,
        const sandbox::detail::io_failure<DWORD>& stdout_error,
        const sandbox::detail::io_failure<DWORD>& stderr_error,
        const std::optional<Error>& observed)
    {
        std::vector<Error> errors;
        if (auto error = observed_io_error("WriteFile(stdin)", stdin_error))
        {
            if (!sandbox::detail::io_already_observed(*error, observed))
                errors.push_back(std::move(*error));
        }
        if (auto error = observed_io_error("ReadFile(stdout)", stdout_error))
        {
            if (!sandbox::detail::io_already_observed(*error, observed))
                errors.push_back(std::move(*error));
        }
        if (auto error = observed_io_error("ReadFile(stderr)", stderr_error))
        {
            if (!sandbox::detail::io_already_observed(*error, observed))
                errors.push_back(std::move(*error));
        }

        if (errors.empty())
            return std::nullopt;
        if (errors.size() == 1)
            return std::move(errors.front());
        return sandbox::detail::make_error(
            "process_io",
            "operation_failed",
            "multiple sandbox process I/O operations failed",
            nullptr,
            std::move(errors));
    }

    void merge_failure(std::optional<Error>& destination, Error error)
    {
        if (!destination)
        {
            destination = std::move(error);
            return;
        }
        Error combined = sandbox::detail::make_error(
            "run_process",
            "operation_failed",
            "multiple sandbox process operations failed");
        combined.causes.push_back(std::move(*destination));
        combined.causes.push_back(std::move(error));
        destination = std::move(combined);
    }

    Result<pipe_pair> create_pipe(bool parent_reads)
    {
        SECURITY_ATTRIBUTES security{};
        security.nLength = sizeof(security);
        security.bInheritHandle = TRUE;

        HANDLE raw_read = nullptr;
        HANDLE raw_write = nullptr;
        if (!CreatePipe(&raw_read, &raw_write, &security, 0))
        {
            return Result<pipe_pair>::failure(sandbox::detail::make_native_error(
                "CreatePipe(sandbox process)", GetLastError()));
        }

        pipe_pair pipe{
            own_handle(raw_read),
            own_handle(raw_write),
        };

        HANDLE parent_handle = parent_reads
            ? static_cast<HANDLE>(pipe.read.get())
            : static_cast<HANDLE>(pipe.write.get());
        if (!SetHandleInformation(parent_handle, HANDLE_FLAG_INHERIT, 0))
        {
            return Result<pipe_pair>::failure(sandbox::detail::make_native_error(
                "SetHandleInformation(sandbox process)", GetLastError()));
        }
        return Result<pipe_pair>::success(std::move(pipe));
    }

    void read_pipe(
        unique_handle handle,
        std::string& output,
        sandbox::detail::io_failure<DWORD>& io_error,
        const process_request::output_sink& sink) noexcept
    {
        std::array<char, 8192> buffer{};
        for (;;)
        {
            DWORD read = 0;
            if (!ReadFile(
                    static_cast<HANDLE>(handle.get()),
                    buffer.data(),
                    static_cast<DWORD>(buffer.size()),
                    &read,
                    nullptr))
            {
                const DWORD error = GetLastError();
                remember_io_error(io_error, error);
                return;
            }
            if (read == 0)
                return;
            auto delivered = sandbox::detail::deliver_process_output(
                sink, output, {buffer.data(), read});
            if (delivered.error)
            {
                io_error.record_error(std::move(*delivered.error));
                return;
            }
        }
    }

    void write_pipe(
        unique_handle handle,
        const process_request& request,
        sandbox::detail::io_failure<DWORD>& io_error,
        std::stop_token stop) noexcept
    {
        bool initial = true;
        for (;;)
        {
            auto next = sandbox::detail::next_process_input(request, stop, initial);
            if (next.error)
            {
                io_error.record_error(std::move(*next.error));
                return;
            }
            if (!*next.value)
                return;

            const auto& input = **next.value;
            std::size_t offset = 0;
            while (offset < input.size())
            {
                DWORD written = 0;
                const DWORD remaining = static_cast<DWORD>(
                    (std::min)(
                        input.size() - offset,
                        static_cast<std::size_t>(
                            (std::numeric_limits<DWORD>::max)())));
                if (!WriteFile(
                        static_cast<HANDLE>(handle.get()),
                        input.data() + offset,
                        remaining,
                        &written,
                        nullptr))
                {
                    const DWORD error = GetLastError();
                    remember_io_error(io_error, error);
                    return;
                }
                if (written == 0)
                {
                    io_error.record_no_progress(offset, remaining);
                    return;
                }
                offset += written;
            }
        }
    }
}
