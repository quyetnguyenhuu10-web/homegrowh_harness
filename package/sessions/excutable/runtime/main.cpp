#include "command.h"
#include "event_forwarder.h"
#include "ipc_failure.h"
#include "runtime.h"

#include <ipc>

#include <exception>
#include <condition_variable>
#include <deque>
#include <iostream>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <utility>

namespace
{
    constexpr int usage_exit_code = 2;
    constexpr int runtime_exit_code = 1;

    class CommandExecutor final
    {
    public:
        explicit CommandExecutor(sessions_runtime::Runtime& runtime)
            : runtime_(runtime), thread_([this] { run(); })
        {
        }

        CommandExecutor(const CommandExecutor&) = delete;
        CommandExecutor& operator=(const CommandExecutor&) = delete;

        ~CommandExecutor()
        {
            runtime_.request_close();
            close_input();
            join();
        }

        bool submit(sessions_runtime::Command&& command)
        {
            {
                std::lock_guard lock(mutex_);
                if (input_closed_)
                    return false;
                queue_.push_back(std::move(command));
            }
            ready_.notify_one();
            return true;
        }

        void close_input() noexcept
        {
            {
                std::lock_guard lock(mutex_);
                input_closed_ = true;
            }
            ready_.notify_all();
        }

        void join() noexcept
        {
            if (thread_.joinable())
                thread_.join();
        }

    private:
        void run() noexcept
        {
            for (;;)
            {
                sessions_runtime::Command command;
                {
                    std::unique_lock lock(mutex_);
                    ready_.wait(lock, [this]
                    {
                        return input_closed_ || !queue_.empty();
                    });
                    if (queue_.empty())
                        return;
                    command = std::move(queue_.front());
                    queue_.pop_front();
                }
                if (runtime_.execute(std::move(command)))
                    return;
            }
        }

        sessions_runtime::Runtime& runtime_;
        std::mutex mutex_;
        std::condition_variable ready_;
        std::deque<sessions_runtime::Command> queue_;
        bool input_closed_ = false;
        std::thread thread_;
    };

    void print_usage(const char* executable)
    {
        std::cerr
            << "usage:\n"
            << "  " << executable << " <ipc-name>\n";
    }

    void print_failure(std::exception_ptr error) noexcept
    {
        if (error == nullptr)
            return;

        try
        {
            std::rethrow_exception(error);
        }
        catch (const sessions_runtime::IpcFailure& failure)
        {
            std::cerr << nlohmann::json(failure.error()).dump(4) << '\n';
        }
        catch (const std::exception& exception)
        {
            std::cerr
                << "session runtime error: "
                << exception.what()
                << '\n';
        }
        catch (...)
        {
            std::cerr << "session runtime error: unknown exception\n";
        }
    }
}

int main(int argc, char** argv)
{
    sessions_runtime::Runtime runtime;

    if (argc != 2)
    {
        const std::exception_ptr error = std::make_exception_ptr(
            std::invalid_argument(
                "usage: session_runtime <ipc-name>"));
        runtime.emit_runtime_failure(
            "arguments",
            error,
            usage_exit_code);
        print_usage(argv[0]);
        return usage_exit_code;
    }

    try
    {
        ipc::connection_result connected = ipc::connect(argv[1]);
        if (connected.error)
        {
            const std::exception_ptr error = std::make_exception_ptr(
                sessions_runtime::IpcFailure(std::move(*connected.error)));
            runtime.emit_runtime_failure(
                "ipc_connect",
                error,
                runtime_exit_code);
            print_failure(error);
            return runtime_exit_code;
        }

        ipc::connection connection = std::move(connected.value);
        sessions_runtime::EventForwarder forwarder(connection);
        CommandExecutor commands(runtime);

        forwarder.start();
        runtime.emit_ready();

        for (;;)
        {
            try
            {
                forwarder.rethrow_if_failed();
            }
            catch (...)
            {
                const std::exception_ptr error = std::current_exception();
                runtime.emit_runtime_failure(
                    "event_forwarder",
                    error,
                    runtime_exit_code);
                forwarder.stop();
                print_failure(error);
                return runtime_exit_code;
            }

            ipc::read_result read = ipc::read(connection);
            if (read.error)
            {
                const std::exception_ptr error = std::make_exception_ptr(
                    sessions_runtime::IpcFailure(std::move(*read.error)));
                runtime.emit_runtime_failure(
                    "ipc_read",
                    error,
                    runtime_exit_code);
                forwarder.stop();
                print_failure(error);
                return runtime_exit_code;
            }
            if (read.closed)
            {
                runtime.request_close();
                commands.close_input();
                break;
            }

            try
            {
                sessions_runtime::Command command =
                    sessions_runtime::decode_command(read.data);
                const bool closing =
                    command.opcode == sessions_runtime::CommandOpcode::close;
                const bool cancelling =
                    command.opcode == sessions_runtime::CommandOpcode::cancel_session;
                if (cancelling) runtime.request_cancel(command);
                if (closing)
                    runtime.request_close();
                if (!commands.submit(std::move(command)))
                {
                    throw std::logic_error(
                        "session runtime command executor is closed");
                }
                if (closing)
                {
                    commands.close_input();
                    break;
                }
            }
            catch (...)
            {
                runtime.emit_protocol_error(
                    std::current_exception());
            }
        }

        commands.close_input();
        commands.join();
        forwarder.stop();
        try
        {
            forwarder.rethrow_if_failed();
        }
        catch (...)
        {
            const std::exception_ptr error = std::current_exception();
            runtime.emit_runtime_failure(
                "event_forwarder",
                error,
                runtime_exit_code);
            print_failure(error);
            return runtime_exit_code;
        }
        return 0;
    }
    catch (...)
    {
        const std::exception_ptr error = std::current_exception();
        runtime.emit_runtime_failure(
            "startup",
            error,
            runtime_exit_code);
        print_failure(error);
        return runtime_exit_code;
    }
}
