#pragma once

#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <sandbox>
#include "../../error/error.shared_leaf.h"
#include "native_resource.shared_leaf.h"

#include <optional>
#include <stop_token>
#include <string>
#include <thread>
#include <utility>

namespace sandbox::detail::process::windows
{
struct pipe_pair
{
    unique_handle read;
    unique_handle write;
};

class joining_thread final
{
  public:
    template <typename Function, typename... Arguments>
    explicit joining_thread(Function&& function, Arguments&&... arguments)
        : thread_(std::forward<Function>(function), std::forward<Arguments>(arguments)...)
    {
    }

    joining_thread(const joining_thread&) = delete;
    joining_thread& operator=(const joining_thread&) = delete;

    ~joining_thread();
    void join();
    void protect_on_unwind(std::stop_source& source, HANDLE job, DWORD& error) noexcept;

  private:
    std::thread thread_;
    std::stop_source* input_stop_ = nullptr;
    HANDLE job_ = nullptr;
    DWORD* cleanup_error_ = nullptr;
};

Result<pipe_pair> create_pipe(bool parent_reads);
void read_pipe(unique_handle handle, std::string& output, sandbox::detail::io_failure<DWORD>& io_error,
               const process_request::output_sink& sink) noexcept;
void write_pipe(unique_handle handle, const process_request& request,
                sandbox::detail::io_failure<DWORD>& io_error, std::stop_token stop) noexcept;
std::optional<Error> collect_io_errors(const sandbox::detail::io_failure<DWORD>& stdin_error,
                                       const sandbox::detail::io_failure<DWORD>& stdout_error,
                                       const sandbox::detail::io_failure<DWORD>& stderr_error,
                                       const std::optional<Error>& observed = std::nullopt);
void merge_failure(std::optional<Error>& destination, Error error);

} // namespace sandbox::detail::process::windows
