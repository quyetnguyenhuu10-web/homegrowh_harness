#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include "process_internal.h"

#include "../error_schema.h"
#include "../process/stream_io.h"

#include <array>
#include <atomic>
#include <cerrno>
#include <cstddef>
#include <system_error>
#include <utility>
#include <vector>

#include <fcntl.h>
#include <unistd.h>

namespace sandbox::detail::process::linux
{
    namespace
    {
        std::optional<Error> observed_io_error(
            const char* operation,
            const sandbox::detail::io_failure<int>& source)
        {
            return source.observe(operation, std::generic_category());
        }
    }

    [[noreturn]] void throw_errno(
        const char* operation,
        int error)
    {
        sandbox::detail::throw_error(
            sandbox::detail::make_system_error(
                operation,
                std::error_code(error, std::generic_category())));
    }

    pipe_pair create_pipe()
    {
        int descriptors[2] = {-1, -1};
        if (pipe2(descriptors, O_CLOEXEC) != 0)
        {
            throw_errno("pipe2");
        }
        return {
            unique_fd(descriptors[0]),
            unique_fd(descriptors[1]),
        };
    }

    void read_pipe(
        unique_fd descriptor,
        std::string& output,
        sandbox::detail::io_failure<int>& io_error,
        const process_request::output_sink& sink) noexcept
    {
        std::array<char, 8192> buffer{};
        for (;;)
        {
            const ssize_t bytes = read(
                descriptor.get(),
                buffer.data(),
                buffer.size());
            if (bytes > 0)
            {
                try
                {
                    sandbox::detail::deliver_process_output(sink, output, {buffer.data(), static_cast<std::size_t>(bytes)});
                }
                catch (...)
                {
                    io_error.record_exception();
                    return;
                }
                continue;
            }
            if (bytes == 0)
                return;
            if (errno == EINTR)
                continue;
            io_error.store(errno, std::memory_order_relaxed);
            return;
        }
    }

    void write_pipe(
        unique_fd descriptor,
        const process_request& request,
        sandbox::detail::io_failure<int>& io_error,
        std::stop_token stop) noexcept
    {
        try
        {
        bool initial = true;
        while (auto chunk = sandbox::detail::next_process_input(request, stop, initial))
        {
        const auto& input = *chunk;
        std::size_t offset = 0;
        while (offset < input.size())
        {
            const ssize_t bytes = write(
                descriptor.get(),
                input.data() + offset,
                input.size() - offset);
            if (bytes > 0)
            {
                offset += static_cast<std::size_t>(bytes);
                continue;
            }
            if (bytes < 0 && errno == EINTR)
                continue;
            if (bytes == 0)
                io_error.record_no_progress(offset, input.size() - offset);
            else
                io_error.store(errno, std::memory_order_relaxed);
            return;
        }
        }
        }
        catch (...) { io_error.record_exception(); }
    }

    std::optional<Error> collect_io_errors(
        const sandbox::detail::io_failure<int>& stdin_error,
        const sandbox::detail::io_failure<int>& stdout_error,
        const sandbox::detail::io_failure<int>& stderr_error,
        const std::optional<Error>& observed)
    {
        std::vector<Error> errors;
        if (auto error = observed_io_error("write(stdin)", stdin_error))
        {
            if (!sandbox::detail::io_already_observed(*error, observed))
                errors.push_back(std::move(*error));
        }
        if (auto error = observed_io_error("read(stdout)", stdout_error))
        {
            if (!sandbox::detail::io_already_observed(*error, observed))
                errors.push_back(std::move(*error));
        }
        if (auto error = observed_io_error("read(stderr)", stderr_error))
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
}
