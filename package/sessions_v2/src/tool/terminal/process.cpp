#include "process.h"
#include <error/error.h>
#include <error/event_port.h>
#include <chrono>
#include <limits>
namespace sessions_v2::detail
{
    namespace
    {
        [[noreturn]] void closed(std::string_view id)
        {
            throw ErrorException(Error{"sessions_v2", "terminal_control", "state_error",
                "Terminal input is closed", {{{"terminalId", id}}}, {}});
        }
    }
    TerminalProcess::TerminalProcess(std::string&& id, account_sandbox::native_request&& request,
        std::stop_token close_token, OutputSink live_output)
        : request_(std::move(request)), id_(std::move(id)), live_output_(std::move(live_output))
    {
        if (!request_.terminal) throw ErrorException(Error{"sessions_v2", "terminal_run", "validation_error",
            "Terminal requires a PTY request", {}, {}});
        request_.stdin_source = {this, &input};
        request_.stdout_sink = {this, &output};
        request_.terminal->started = {this, &started};
        request_.terminal->control_source = {this, &next_control};
        request_.terminal->control_sink = {this, &controlled};
        process_ = std::jthread([this](std::stop_token stop) { run(stop); });
        close_callback_.emplace(close_token, std::function<void()>([this] {
            process_.request_stop(); wake_.notify_all();
        }));
    }
    TerminalProcess::~TerminalProcess()
    {
        close_callback_.reset();
        process_.request_stop(); wake_.notify_all();
        if (process_.joinable()) process_.join();
    }
    void TerminalProcess::run(std::stop_token stop) noexcept
    {
        try {
            request_.stop_token = stop;
            auto result = account_sandbox::run_native(request_);
            output_.finish();
            {
                std::lock_guard lock(mutex_);
                runner_exit_ = result.exit_code;
                if (result.error) {
                    result.error->data.push_back({{"stderr", std::move(result.stderr_text)}});
                    error_ = convert_error<Error>(std::move(*result.error));
                } else if (!result) error_ = Error{"sessions_v2", "terminal_run", "process_error",
                    "Terminal process did not start", {{{"started", result.started}}}, {}};
                done_ = true;
            }
            wake_.notify_all();
            checked_port(event_port::Emit{"sessions_v2", event_port::Level::info, "terminal_exited", {}, status()});
        } catch (...) {
            std::lock_guard lock(mutex_);
            auto error = exception_error("terminal_run", std::current_exception());
            if (error_) error.causes.push_back(std::move(*error_));
            error_ = std::move(error); done_ = true; wake_.notify_all();
        }
    }
    void TerminalProcess::await_start(std::uint32_t timeout_ms)
    {
        std::unique_lock lock(mutex_);
        const auto bound = (std::min)(timeout_ms, request_.startup_timeout_ms);
        const bool ready = wake_.wait_for(lock, std::chrono::milliseconds(bound),
            [&] { return started_ || done_ || process_.get_stop_token().stop_requested(); });
        if (error_) throw ErrorException(Error(*error_));
        if (!ready) throw ErrorException(Error{"sessions_v2", "terminal_run", "timeout",
            "Terminal startup exceeded its timeout", {{{"terminalId", id_}, {"timeout_ms", bound}}}, {}});
        if (!started_ || done_) throw ErrorException(Error{"sessions_v2", "terminal_run", "cancelled",
            "Terminal exited or was cancelled before startup", {{{"terminalId", id_}}}, {}});
    }
    void TerminalProcess::write(std::string&& command, bool stop_before)
    {
        while (!command.empty() && (command.back() == '\r' || command.back() == '\n')) command.pop_back();
        if (command.empty()) throw ErrorException(Error{"sessions_v2", "terminal_write", "validation_error",
            "Terminal command must not be empty", {{{"terminalId", id_}}}, {}});
        if (stop_before) command.insert(0, 1, '\x03');
        command.push_back('\r');
        { std::lock_guard lock(mutex_);
          if (error_) throw ErrorException(Error(*error_));
          if (closing_ || killed_ || done_) closed(id_);
          input_.push_back(std::move(command)); }
        wake_.notify_all();
    }
    void TerminalProcess::write_raw(std::string bytes)
    {
        if (bytes.empty() || bytes.size() > 65536)
            throw ErrorException(Error{"sessions_v2", "terminal_input", "validation_error",
                "Raw terminal input must contain 1..65536 bytes", {{{"terminalId", id_}}}, {}});
        { std::lock_guard lock(mutex_);
          if (error_) throw ErrorException(Error(*error_));
          if (closing_ || killed_ || done_) closed(id_);
          input_.push_back(std::move(bytes)); }
        wake_.notify_all();
    }
    void TerminalProcess::close_input()
    {
        { std::lock_guard lock(mutex_); closing_ = true; }
        wake_.notify_all();
    }
    void TerminalProcess::resize(account_sandbox::terminal_size size, std::uint32_t timeout_ms)
    {
        send_control({account_sandbox::terminal_control_kind::resize, size}, timeout_ms);
    }
    void TerminalProcess::kill(std::uint32_t timeout_ms)
    {
        send_control({account_sandbox::terminal_control_kind::kill, {0, 0}}, timeout_ms);
    }
    void TerminalProcess::send_control(account_sandbox::terminal_control instruction, std::uint32_t timeout_ms)
    {
        const bool killing = instruction.kind == account_sandbox::terminal_control_kind::kill;
        const auto operation = killing ? "terminal_kill" : "terminal_resize";
        auto control = std::make_shared<Control>(); control->instruction = instruction;
        std::unique_lock lock(mutex_);
        if (error_) throw ErrorException(Error(*error_));
        if (closing_ || killed_ || done_) closed(id_);
        controls_.push_back(control); wake_.notify_all();
        const auto ready = [&] { return control->done || done_ || process_.get_stop_token().stop_requested(); };
        const bool received = timeout_ms == (std::numeric_limits<std::uint32_t>::max)()
            ? (wake_.wait(lock, ready), true) : wake_.wait_for(lock, std::chrono::milliseconds(timeout_ms), ready);
        if (control->error) throw ErrorException(Error(*control->error));
        if (control->done) {
            if (killing) killed_ = true;
            return;
        }
        if (error_) throw ErrorException(Error(*error_));
        if (!received) throw ErrorException(Error{"sessions_v2", operation, "timeout",
            "PTY control acknowledgement exceeded its timeout",
            {{{"terminalId", id_}, {"timeout_ms", timeout_ms},
              {"termination_may_have_occurred", killing}}}, {}});
        if (killing) throw ErrorException(Error{"sessions_v2", operation, "state_error",
            "PTY exited before kill acknowledgement",
            {{{"terminalId", id_}, {"termination_may_have_occurred", true}}}, {}});
        closed(id_);
    }
    nlohmann::json TerminalProcess::locked_status() const
    {
        return {{"terminalId", id_}, {"interactive", true}, {"pid", pid_}, {"running", started_ && !done_},
            {"status", done_ ? (killed_ ? "killed" : error_ ? "failed" : "exited") : started_ ? "running" : "starting"},
            {"killed", killed_},
            {"cursor", cursor_}, {"runnerExitCode", done_ ? nlohmann::json(runner_exit_) : nlohmann::json(nullptr)},
            {"exitCode", done_ && !error_ ? nlohmann::json(runner_exit_) : nlohmann::json(nullptr)},
            {"error", error_ ? nlohmann::json(*error_) : nlohmann::json(nullptr)}};
    }
    nlohmann::json TerminalProcess::status() const { std::lock_guard lock(mutex_); return locked_status(); }
    nlohmann::json TerminalProcess::read(std::uint64_t cursor, std::size_t limit) const
    {
        auto value = output_.read(cursor, limit);
        auto metadata = status();
        const auto next = value.at("cursor");
        value.update(metadata); value["cursor"] = next;
        return value;
    }
}
