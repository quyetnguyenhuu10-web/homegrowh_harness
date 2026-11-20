#include "command.h"
#include "event_forwarder.h"
#include "hub_error.h"
#include "runtime.h"

#include <message_hub/message_hub.h>
#include <event_port_capabilities.contract.h>
#include <event_port>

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
sessions_v2::detail::EventPortCapabilities native_event_port_capabilities()
{
    using Port = sessions_v2::detail::EventPortCapabilities;
    return {static_cast<decltype(Port::register_operation)>(&event_port::port),
            static_cast<decltype(Port::read_operation)>(&event_port::port),
            static_cast<decltype(Port::emit_operation)>(&event_port::port),
            static_cast<decltype(Port::close_operation)>(&event_port::port)};
}

constexpr int usage_exit_code = 2;
constexpr int runtime_exit_code = 1;

class CommandExecutor final
{
  public:
    explicit CommandExecutor(sessions_v2_runtime::Runtime& runtime)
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

    bool submit(sessions_v2_runtime::Command&& command)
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
            sessions_v2_runtime::Command command;
            {
                std::unique_lock lock(mutex_);
                ready_.wait(lock, [this] { return input_closed_ || !queue_.empty(); });
                if (queue_.empty())
                    return;
                command = std::move(queue_.front());
                queue_.pop_front();
            }
            if (runtime_.execute(std::move(command)))
                return;
        }
    }

    sessions_v2_runtime::Runtime& runtime_;
    std::mutex mutex_;
    std::condition_variable ready_;
    std::deque<sessions_v2_runtime::Command> queue_;
    bool input_closed_ = false;
    std::thread thread_;
};

void print_usage(const char* executable)
{
    std::cerr << "usage:\n"
              << "  " << executable << " <message-hub-endpoint>\n";
}

void print_failure(std::exception_ptr error) noexcept
{
    if (error == nullptr)
        return;

    try
    {
        std::rethrow_exception(error);
    }
    catch (const sessions_v2::ErrorException& failure)
    {
        std::cerr << nlohmann::json(failure.error()).dump(4) << '\n';
    }
    catch (const std::exception& exception)
    {
        std::cerr << "session runtime error: " << exception.what() << '\n';
    }
    catch (...)
    {
        std::cerr << "session runtime error: unknown exception\n";
    }
}
} // namespace

int main(int argc, char** argv)
{
    const auto port = native_event_port_capabilities();
    sessions_v2_runtime::Runtime runtime(port);

    if (argc != 2)
    {
        const std::exception_ptr error =
            std::make_exception_ptr(std::invalid_argument("usage: session_runtime <message-hub-endpoint>"));
        runtime.emit_runtime_failure("arguments", error, usage_exit_code);
        print_usage(argv[0]);
        return usage_exit_code;
    }

    try
    {
        const std::string endpoint = argv[1];
        const auto prefix = endpoint.find("hh-session-runtime-");
        if (prefix == std::string::npos)
            throw std::invalid_argument("Session Message Hub endpoint has no runtime identity");
        const std::string identity = endpoint.substr(prefix + sizeof("hh-session-runtime-") - 1);
        const std::string commands_address = "session." + identity + ".commands";
        const std::string events_address = "session." + identity + ".events";
        auto connected = message_hub::Client::connect(endpoint);
        if (!connected.ok())
        {
            const std::exception_ptr error = std::make_exception_ptr(
                sessions_v2::ErrorException(sessions_v2_runtime::hub_error(*connected.error)));
            runtime.emit_runtime_failure("hub_connect", error, runtime_exit_code);
            print_failure(error);
            return runtime_exit_code;
        }

        auto connection = std::move(*connected.value);
        auto registration = connection->register_address(commands_address);
        if (!registration.ok())
            throw sessions_v2::ErrorException(sessions_v2_runtime::hub_error(*registration.error));
        const std::string command_handle = std::move(*registration.value);
        sessions_v2_runtime::EventForwarder forwarder(*connection, events_address, commands_address, port);
        CommandExecutor commands(runtime);
        std::uint64_t last_received_command_id = 0;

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
                runtime.emit_runtime_failure("event_forwarder", error, runtime_exit_code);
                forwarder.stop();
                print_failure(error);
                return runtime_exit_code;
            }

            auto read = connection->receive(command_handle);
            if (!read.ok())
            {
                const std::exception_ptr error = std::make_exception_ptr(
                    sessions_v2::ErrorException(sessions_v2_runtime::hub_error(*read.error)));
                runtime.emit_runtime_failure("hub_read", error, runtime_exit_code);
                forwarder.stop();
                print_failure(error);
                return runtime_exit_code;
            }
            if (read.value->kind == message_hub::MessageKind::receipt)
            {
                // These receipts correlate EventForwarder's outgoing message_id;
                // they must never be decoded as Session commands.
                const auto& status = read.value->status;
                if (status == "delivered")
                {
                    forwarder.delivered(read.value->message_id);
                    continue;
                }
                if (status == "accepted")
                    continue;
                const auto type =
                    status == "failed" || status == "unconfirmed" ? "dependency_error" : "protocol_error";
                const std::exception_ptr error = std::make_exception_ptr(sessions_v2::ErrorException(
                    sessions_v2::Error{"session_runtime",
                                       "hub_event_delivery",
                                       type,
                                       "EventPort event delivery through Message Hub was not confirmed",
                                       {{{"message_id", read.value->message_id},
                                         {"status", status},
                                         {"address", events_address}}},
                                       {}}));
                runtime.emit_runtime_failure("hub_event_delivery", error, runtime_exit_code);
                forwarder.stop();
                print_failure(error);
                return runtime_exit_code;
            }
            if (read.value->payload.empty())
            {
                runtime.request_close();
                commands.close_input();
                break;
            }

            try
            {
                sessions_v2_runtime::Command command =
                    sessions_v2_runtime::decode_command(read.value->payload);
                // The reader, not the potentially blocked executor, validates
                // command IDs for both ordinary and immediate control input.
                if (command.id <= last_received_command_id)
                    throw sessions_v2::ErrorException(sessions_v2::Error{
                        "session_runtime",
                        "decode_command",
                        "protocol_error",
                        "Command IDs must increase in Message Hub receive order",
                        {{{"command_id", command.id}, {"previous", last_received_command_id}}},
                        {}});
                last_received_command_id = command.id;
                if (command.opcode == sessions_v2_runtime::CommandOpcode::enqueue_user_message)
                {
                    runtime.accept_intervention(command);
                    continue;
                }
                if (command.opcode == sessions_v2_runtime::CommandOpcode::pause_session ||
                    command.opcode == sessions_v2_runtime::CommandOpcode::resume_session)
                {
                    runtime.accept_pause_control(command);
                    continue;
                }
                const bool cancelling = command.opcode == sessions_v2_runtime::CommandOpcode::cancel_session;
                if (cancelling)
                    runtime.request_cancel(command);
                if (!commands.submit(std::move(command)))
                {
                    throw std::logic_error("session runtime command executor is closed");
                }
                // SESSION_V2_TERMINAL_NOTE(2026-10-12): Session.close no
                // longer means runtime shutdown. Only an explicit transport
                // shutdown ends this process and releases its Session resources.
            }
            catch (...)
            {
                runtime.emit_protocol_error(std::current_exception());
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
            runtime.emit_runtime_failure("event_forwarder", error, runtime_exit_code);
            print_failure(error);
            return runtime_exit_code;
        }
        return 0;
    }
    catch (...)
    {
        const std::exception_ptr error = std::current_exception();
        runtime.emit_runtime_failure("startup", error, runtime_exit_code);
        print_failure(error);
        return runtime_exit_code;
    }
}
