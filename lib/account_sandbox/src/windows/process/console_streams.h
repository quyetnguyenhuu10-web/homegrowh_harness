#pragma once
#include "child_stdio.h"
#include <mutex>
#include <thread>

namespace account_sandbox::detail
{
    // ConPTY owns synchronous anonymous endpoints. These pumps relay the
    // existing broker transport without passing named/overlapped pipes to it.
    class console_streams final
    {
        handle named_input_, named_output_, input_write_, output_read_;
        handle input_read_, output_write_;
        std::array<handle, 2> done_;
        std::array<std::jthread, 2> pumps_;
        std::array<handle, 2> thread_handles_;
        std::mutex mutex_;
        std::vector<Error> errors_;
        void input(std::stop_token) noexcept;
        void output(std::stop_token) noexcept;
        void record(const std::exception&) noexcept;
    public:
        explicit console_streams(const child_stdio&);
        ~console_streams();
        HANDLE console_input() const { return input_read_.get(); }
        HANDLE console_output() const { return output_write_.get(); }
        void start();
        void attached();
        void finish(result&);
    };
}
