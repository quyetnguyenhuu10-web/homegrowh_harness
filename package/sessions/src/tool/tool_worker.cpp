#include "tool_worker.h"
#include <error/error.h>
#include <chrono>
#include <utility>

namespace sessions::detail
{
    namespace
    {
        [[noreturn]] void protocol_error(const char* message, nlohmann::json&& data)
        {
            throw ErrorException(Error{"sessions", "tool_worker", "protocol_error", message, {std::move(data)}, {}});
        }
        void require_exit(const sandbox::process_results& result)
        {
            if (!result.state.started || result.state.exit_code != 0)
            {
                const auto packet = nlohmann::json::parse(result.stderr_text, nullptr, false);
                if (packet.is_object() && packet.contains("error"))
                {
                    auto native = sandbox::deserialize_error(packet.at("error"));
                    if (native.value) throw ErrorException(convert_error<Error>(std::move(*native.value)));
                    throw ErrorException(convert_error<Error>(std::move(*native.error)));
                }
                throw ErrorException(Error{"sessions", "tool_worker", "process_error", "Tool runtime did not exit successfully",
                    {{{"started", result.state.started}, {"exit_code", result.state.exit_code},
                        {"stderr", result.stderr_text}}}, {}});
            }
        }
    }
    ToolWorker::ToolWorker(sandbox::process_request&& request, std::stop_token close_token)
        : request_(std::move(request))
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
    sandbox::Result<std::optional<std::string>> ToolWorker::input(void* raw, std::stop_token stop)
    {
        try
        {
            auto& worker = *static_cast<ToolWorker*>(raw);
            std::stop_callback notify(stop, [&worker] { worker.wake_.notify_all(); });
            std::unique_lock lock(worker.mutex_);
            worker.wake_.wait(lock, [&] { return stop.stop_requested() || worker.closing_ || !worker.input_.empty(); });
            if (stop.stop_requested() || worker.input_.empty())
                return sandbox::Result<std::optional<std::string>>::success(std::nullopt);
            auto frame = std::move(worker.input_.front());
            worker.input_.pop_front();
            return sandbox::Result<std::optional<std::string>>::success(std::move(frame));
        }
        catch (...)
        {
            return sandbox::Result<std::optional<std::string>>::failure(
                convert_error<sandbox::Error>(exception_error("tool_worker_input", std::current_exception())));
        }
    }
    sandbox::Result<void> ToolWorker::output(void* raw, std::string_view chunk)
    {
        try
        {
            auto& worker = *static_cast<ToolWorker*>(raw);
            std::lock_guard lock(worker.mutex_);
            worker.partial_output_.append(chunk);
            for (auto newline = worker.partial_output_.find('\n'); newline != std::string::npos;
                newline = worker.partial_output_.find('\n'))
            {
                auto packet = nlohmann::json::parse(worker.partial_output_.substr(0, newline));
                worker.partial_output_.erase(0, newline + 1);
                if (!packet.is_object()) protocol_error("Tool runtime packet must be an object", {{"packet", packet}});
                worker.output_.push_back(std::move(packet));
            }
            worker.wake_.notify_all();
            return sandbox::Result<void>::success();
        }
        catch (...)
        {
            return sandbox::Result<void>::failure(
                convert_error<sandbox::Error>(exception_error("tool_worker_output", std::current_exception())));
        }
    }
    void ToolWorker::run(std::stop_token stop) noexcept
    {
        std::exception_ptr error;
        try
        {
            request_.stop_token = stop;
            auto result = sandbox::process(request_);
            if (result.error) throw ErrorException(convert_error<Error>(std::move(*result.error)));
            require_exit(request_.results);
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
        if (!wake_.wait_for(lock, std::chrono::milliseconds(timeout_ms), [&] { return done_ || !output_.empty(); }))
        {
            lock.unlock();
            cancel();
            lock.lock();
            std::vector<Error> causes;
            if (error_) causes.push_back(exception_error("tool_worker", error_));
            throw ErrorException(Error{"sessions", "approve_tool", "timeout", "Tool result exceeded its timeout",
                {{{"command_id", id}, {"timeout_ms", timeout_ms}}}, std::move(causes)});
        }
        if (error_) std::rethrow_exception(error_);
        if (output_.empty()) protocol_error("Tool runtime exited without a result", {{"command_id", id}});
        auto packet = std::move(output_.front());
        output_.pop_front();
        if (packet.value("command_id", nlohmann::json()) != id || !packet.contains("tool_call")
            || !packet.at("tool_call").is_object() || !packet.contains("result") || !packet.at("result").is_object())
            protocol_error("Tool result does not match the approved command", {{"command_id", id}, {"packet", packet}});
        const auto& canonical = packet.at("tool_call");
        if (!canonical.contains("id") || !canonical.at("id").is_string()
            || packet.at("result").value("tool_call_id", nlohmann::json()) != canonical.at("id"))
            protocol_error("Tool result call id does not match the canonical call", {{"command_id", id}, {"packet", packet}});
        return packet;
    }
    void ToolWorker::finish(std::uint32_t timeout_ms)
    {
        {
            std::unique_lock lock(mutex_);
            closing_ = true;
            wake_.notify_all();
            if (!wake_.wait_for(lock, std::chrono::milliseconds(timeout_ms), [&] { return done_; }))
            {
                lock.unlock();
                cancel();
                lock.lock();
                std::vector<Error> causes;
                if (error_) causes.push_back(exception_error("tool_worker", error_));
                throw ErrorException(Error{"sessions", "complete_request", "timeout", "Tool runtime did not exit after EOF",
                    {{{"timeout_ms", timeout_ms}}}, std::move(causes)});
            }
        }
        if (process_.joinable()) process_.join();
        std::lock_guard lock(mutex_);
        if (error_) std::rethrow_exception(error_);
        if (!output_.empty()) protocol_error("Tool runtime returned an unsolicited result", {{"packet", output_.front()}});
    }
}
