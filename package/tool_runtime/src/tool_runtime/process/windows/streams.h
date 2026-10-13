#pragma once
#include "resources.h"
#include "../process.h"
#include <array>
#include <atomic>
#include <thread>
namespace tool_runtime::detail::process
{
    class stream_pumps final
    {
        std::array<std::thread, 3> threads_;
        std::array<unique_handle, 3> done_;
        std::array<DWORD, 3> close_errors_{};
        std::array<std::optional<Error>, 3>& errors_;
        std::atomic<bool> stopped_{false};
        bool cancel_ = true;
        void cancel(unsigned) noexcept;
        template<class Operation> void start(unsigned i, Operation&& operation)
        {
            threads_[i] = std::thread([this, i, operation = std::forward<Operation>(operation)]() mutable {
                try { operation(); } catch (...) { append_error(errors_[i], current_exception_error("process_stream")); }
                if (!SetEvent(static_cast<HANDLE>(done_[i].get())))
                    append_error(errors_[i], win32_error("process_stream", "SetEvent", GetLastError()));
            });
        }
    public:
        explicit stream_pumps(std::array<std::optional<Error>, 3>& errors);
        ~stream_pumps();
        void start(unique_handle&& input, unique_handle&& output, unique_handle&& error,
            const std::string& stdin_data, result& result, std::size_t max_output_bytes);
        void completed() noexcept { cancel_ = false; }
    };
}
