#pragma once
#include <sandbox>
#include "process_handles.shared_leaf.h"
#include "../../error/error.shared_leaf.h"
#include <optional>
#include <stop_token>
#include <string>
namespace sandbox::detail::process::linux
{
Result<pipe_pair> create_pipe();

void read_pipe(unique_fd descriptor, std::string& output, sandbox::detail::io_failure<int>& io_error,
               const process_request::output_sink& sink) noexcept;

void write_pipe(unique_fd descriptor, const process_request& request,
                sandbox::detail::io_failure<int>& io_error, std::stop_token stop) noexcept;

std::optional<Error> collect_io_errors(const sandbox::detail::io_failure<int>& stdin_error,
                                       const sandbox::detail::io_failure<int>& stdout_error,
                                       const sandbox::detail::io_failure<int>& stderr_error,
                                       const std::optional<Error>& observed = std::nullopt);
} // namespace sandbox::detail::process::linux
