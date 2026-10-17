#include "tool_worker.h"
#include "tool_worker.packet.h"
#include "unrestricted_runtime.h"
#include <error/error.shared_leaf.h>
#include <chrono>
#include <limits>
#include <utility>
#include <Windows.h>

namespace sessions_v2::detail
{
    namespace
    {
        [[noreturn]] void protocol_error(const char* message, nlohmann::json&& data)
        {
            throw ErrorException(Error{"sessions_v2", "tool_worker", "protocol_error", message, {std::move(data)}, {}});
        }
        void require_exit(account_sandbox::result&& result)
        {
            if (result.error)
            {
                result.error->data.push_back({{"stderr", std::move(result.stderr_text)}, {"exit_code", result.exit_code}});
                throw ErrorException(convert_error<Error>(std::move(*result.error)));
            }
            if (!result) throw ErrorException(Error{"sessions_v2", "tool_worker", "process_error",
                "Tool runtime did not exit successfully", {{{"started", result.started},
                {"exit_code", result.exit_code}, {"stderr", std::move(result.stderr_text)}}}, {}});
        }
    }
    ToolWorker::ToolWorker(account_sandbox::native_request&& request, std::stop_token close_token,
        bool unrestricted)
        : request_(std::move(request)), unrestricted_(unrestricted)
    {
        request_.stdin_source = {this, &input};
        request_.stdout_sink = {this, &output};
        process_ = std::jthread([this](std::stop_token stop) { run(stop); });
        close_callback_.emplace(
            close_token,
            std::function<void()>([this]
            {
                process_.request_stop();
                wake_.notify_all();
            }));
    }
    ToolWorker::~ToolWorker() { cancel(); }
    void ToolWorker::cancel() noexcept
    {
        process_.request_stop();
        wake_.notify_all();
        if (process_.joinable()) process_.join();
    }
    account_sandbox::Result<std::optional<std::string>> ToolWorker::input(void* raw, std::stop_token stop)
    {
        try
        {
            auto& worker = *static_cast<ToolWorker*>(raw);
            std::stop_callback notify(stop, [&worker] { worker.wake_.notify_all(); });
            std::unique_lock lock(worker.mutex_);
            worker.wake_.wait(lock, [&] { return stop.stop_requested() || worker.closing_ || !worker.input_.empty(); });
            if (stop.stop_requested() || worker.input_.empty())
                return account_sandbox::Result<std::optional<std::string>>::success({});
            auto frame = std::move(worker.input_.front());
            worker.input_.pop_front();
            return account_sandbox::Result<std::optional<std::string>>::success(std::optional<std::string>(std::move(frame)));
        }
        catch (...)
        {
            return account_sandbox::Result<std::optional<std::string>>::failure(
                convert_error<account_sandbox::Error>(exception_error("tool_worker_input", std::current_exception())));
        }
    }
    account_sandbox::Result<void> ToolWorker::output(void* raw, std::string_view chunk)
    {
        try
        {
            auto& worker = *static_cast<ToolWorker*>(raw);
            std::lock_guard lock(worker.mutex_);
            append_tool_worker_packets(worker.partial_output_, worker.output_, chunk);
            worker.wake_.notify_all();
            return account_sandbox::Result<void>::success();
        }
        catch (...)
        {
            return account_sandbox::Result<void>::failure(
                convert_error<account_sandbox::Error>(exception_error("tool_worker_output", std::current_exception())));
        }
    }
    void ToolWorker::run(std::stop_token stop) noexcept
    {
        std::exception_ptr error;
        try
        {
            request_.stop_token = stop;
            auto result = unrestricted_
                ? run_unrestricted_tool_runtime(request_)
                : account_sandbox::run_native(request_);
            require_exit(std::move(result));
            if (!partial_output_.empty()) protocol_error("Tool runtime returned an incomplete packet", {{"raw", partial_output_}});
        }
        catch (...) { error = std::current_exception(); }
        {
            std::lock_guard lock(mutex_);
            error_ = std::move(error);
            done_ = true;
        }
        wake_.notify_all();
    }
    nlohmann::json ToolWorker::execute(const nlohmann::json& call, std::uint32_t timeout_ms)
    {
        std::unique_lock lock(mutex_);
        if (done_)
        {
            if (error_) std::rethrow_exception(error_);
            protocol_error("Tool runtime exited before a command", {{"command_id", command_id_}});
        }
        const auto id = ++command_id_;
        input_.push_back(nlohmann::json{{"command_id", id}, {"tool_call", call}}.dump() + "\n");
        wake_.notify_all();
        const auto ready = [&] { return done_ || !output_.empty(); };
        const bool received = timeout_ms == (std::numeric_limits<std::uint32_t>::max)()
            ? (wake_.wait(lock, ready), true)
            : wake_.wait_for(lock, std::chrono::milliseconds(timeout_ms), ready);
        if (!received)
        {
            lock.unlock();
            cancel();
            lock.lock();
            std::vector<Error> causes;
            if (error_) causes.push_back(exception_error("tool_worker", error_));
            throw ErrorException(Error{"sessions_v2", "approve_tool", "timeout", "Tool result exceeded its timeout",
                {{{"command_id", id}, {"timeout_ms", timeout_ms}}}, std::move(causes)});
        }
        if (error_) std::rethrow_exception(error_);
        if (output_.empty()) protocol_error("Tool runtime exited without a result", {{"command_id", id}});
        auto packet = std::move(output_.front());
        output_.pop_front();
        validate_tool_worker_packet(packet, id, call);
        return packet;
    }
    void ToolWorker::finish()
    {
        {
            std::unique_lock lock(mutex_);
            closing_ = true;
            wake_.notify_all();
            // tool_result_timeout_ms bounds tool execution only. Idle broker
            // EOF cleanup is independent and can be interrupted by close().
            wake_.wait(lock, [&] { return done_; });
        }
        if (process_.joinable()) process_.join();
        std::lock_guard lock(mutex_);
        if (error_) std::rethrow_exception(error_);
        if (!output_.empty()) protocol_error("Tool runtime returned an unsolicited result", {{"packet", output_.front()}});
    }
}
