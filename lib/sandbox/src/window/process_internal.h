#pragma once

#ifndef NOMINMAX
#define NOMINMAX
#endif

#include "../process/io_failure.h"
#include "../process_config.h"
#include "appcontainer.h"
#include "raii.h"

#include <Windows.h>

#include <array>
#include <chrono>
#include <memory>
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

    struct attribute_list_deleter
    {
        void operator()(void* value) const noexcept;
    };

    using unique_attribute_list = std::unique_ptr<void, attribute_list_deleter>;

    class joining_thread final
    {
    public:
        template <typename Function, typename... Arguments>
        explicit joining_thread(Function&& function, Arguments&&... arguments)
            : thread_(
                std::forward<Function>(function),
                std::forward<Arguments>(arguments)...)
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

    class suspended_process_guard final
    {
    public:
        suspended_process_guard(HANDLE process, DWORD* cleanup_error) noexcept;
        suspended_process_guard(const suspended_process_guard&) = delete;
        suspended_process_guard& operator=(const suspended_process_guard&) = delete;
        ~suspended_process_guard();
        void release() noexcept;

    private:
        HANDLE process_ = nullptr;
        DWORD* cleanup_error_ = nullptr;
        bool active_ = true;
    };

    Error attach_suspended_cleanup_error(Error primary, DWORD cleanup_error);
    [[noreturn]] void throw_win32(const char* action, DWORD error);

    pipe_pair create_pipe(bool parent_reads);
    void read_pipe(unique_handle handle, std::string& output,
        sandbox::detail::io_failure<DWORD>& io_error,
        const process_request::output_sink& sink) noexcept;
    void write_pipe(unique_handle handle, const process_request& request,
        sandbox::detail::io_failure<DWORD>& io_error, std::stop_token stop) noexcept;
    std::optional<Error> collect_io_errors(
        const sandbox::detail::io_failure<DWORD>& stdin_error,
        const sandbox::detail::io_failure<DWORD>& stdout_error,
        const sandbox::detail::io_failure<DWORD>& stderr_error,
        const std::optional<Error>& observed = std::nullopt);
    void merge_failure(std::optional<Error>& destination, Error error);

    std::wstring command_line(const process_request& request);
    unique_attribute_list create_attribute_list(
        const appcontainer_security& security,
        const std::array<HANDLE, 3>& inherited_handles);
    DWORD timeout_value(std::chrono::milliseconds timeout);
}
