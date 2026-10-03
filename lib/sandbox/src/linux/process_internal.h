#pragma once

#include "process.h"

#include "../process/io_failure.h"
#include "../process_config.h"

#include <cerrno>
#include <cstdint>
#include <optional>
#include <stop_token>
#include <string>

#include <sys/types.h>
#include <unistd.h>

namespace sandbox::detail::process::linux
{
    [[noreturn]] void throw_errno(
        const char* operation,
        int error = errno);

    class unique_fd final
    {
    public:
        unique_fd() = default;
        explicit unique_fd(int value) noexcept : value_(value) {}
        unique_fd(const unique_fd&) = delete;
        unique_fd& operator=(const unique_fd&) = delete;

        unique_fd(unique_fd&& other) noexcept
            : value_(other.release())
        {
        }

        unique_fd& operator=(unique_fd&& other) noexcept
        {
            if (this != &other)
                reset(other.release());
            return *this;
        }

        ~unique_fd()
        {
            reset();
        }

        int get() const noexcept { return value_; }

        int release() noexcept
        {
            const int value = value_;
            value_ = -1;
            return value;
        }

        void reset(int next = -1) noexcept
        {
            if (value_ >= 0)
                close(value_);
            value_ = next;
        }

    private:
        int value_ = -1;
    };

    struct pipe_pair
    {
        unique_fd read;
        unique_fd write;
    };

    enum class child_error_stage : std::uint32_t
    {
        set_process_group = 1,
        set_parent_death_signal = 2,
        duplicate_stdin = 3,
        duplicate_stdout = 4,
        duplicate_stderr = 5,
        change_directory = 6,
        apply_landlock = 7,
        execute = 8,
    };

    struct child_error_packet
    {
        child_error_stage stage{};
        int error = 0;
        std::uint32_t detail = 0;
        std::uint32_t permission_index = static_cast<std::uint32_t>(-1);
        int cleanup_error = 0;
        std::uint32_t cleanup_detail = 0;
        int native_result = 0;
    };

    pipe_pair create_pipe();

    void read_pipe(
        unique_fd descriptor,
        std::string& output,
        sandbox::detail::io_failure<int>& io_error,
        const process_request::output_sink& sink) noexcept;

    void write_pipe(
        unique_fd descriptor,
        const process_request& request,
        sandbox::detail::io_failure<int>& io_error,
        std::stop_token stop) noexcept;

    std::optional<Error> collect_io_errors(
        const sandbox::detail::io_failure<int>& stdin_error,
        const sandbox::detail::io_failure<int>& stdout_error,
        const sandbox::detail::io_failure<int>& stderr_error,
        const std::optional<Error>& observed = std::nullopt);

    Error child_setup_error(
        const child_error_packet& packet,
        const process_request& request,
        const process_config& selected);

    int child_exit_code(int status) noexcept;

    [[noreturn]] void run_child(
        const process_request& request,
        const process_config& selected,
        pipe_pair& stdin_pipe,
        pipe_pair& stdout_pipe,
        pipe_pair& stderr_pipe,
        pipe_pair& error_pipe) noexcept;
}
