#include "process.h"
#include <error/error.shared_leaf.h>
#include <error/event_port.h>
#include <chrono>
#include <algorithm>
#include <iomanip>
#include <sstream>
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
        std::stop_token close_token, OutputSink live_output, const std::filesystem::path& log_directory,
        std::uint64_t command_id, std::string command)
        : request_(std::move(request)), id_(std::move(id)), live_output_(std::move(live_output)),
          log_directory_(log_directory), command_number_(command_id)
    {
        if (!request_.terminal) throw ErrorException(Error{"sessions_v2", "terminal_run", "validation_error",
            "Terminal requires native stream settings", {}, {}});
        pty_ = request_.terminal->size.columns != 0;
        if (command.empty() || command_number_ == 0)
            throw ErrorException(Error{"sessions_v2", "terminal_run", "validation_error",
                "Command text and positive command ID are required", {}, {}});
        // A terminal is created by TerminalRun (command 1); each TerminalWrite
        // starts a later, independently numbered command. Do not alter those
        // command logs or any raw UI/DB/event stream.
        if (command_number_ == 1) run_log_filter_.emplace();
        start_command_locked(command);
        // Non-interactive pipe commands receive EOF on stdin, like Codex
        // one-shot execution. PTY commands retain interactive raw input.
        if (pty_) request_.stdin_source = {this, &input};
        request_.stdout_sink = {this, &output};
        if (!pty_) request_.stderr_sink = {this, &pipe_stderr};
        request_.terminal->started = {this, &started};
        if (pty_) {
            request_.terminal->control_source = {this, &next_control};
            request_.terminal->control_sink = {this, &controlled};
        }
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
        std::lock_guard lock(mutex_);
        active_log_.close();
    }
    void TerminalProcess::finish_command_locked(std::string_view reason)
    {
        if (!active_log_.is_open()) return;
        active_log_.seekp(0, std::ios::end);
        if (run_log_filter_) {
            const auto tail = run_log_filter_->finish();
            active_log_.write(tail.data(), static_cast<std::streamsize>(tail.size()));
        }
        // Both values occupy fixed-width fields; updating metadata never
        // truncates output while ReadFile is inspecting an active command.
        active_log_.seekp(reason_position_);
        active_log_ << (reason == "Ctrl C" ? "Ctrl C" : "null  ");
        active_log_.seekp(status_position_);
        active_log_ << "completed";
        active_log_.flush();
        if (!active_log_) throw std::runtime_error("Unable to finalize terminal command log");
        active_log_.close();
    }
    void TerminalProcess::start_command_locked(const std::string& command)
    {
        if (log_directory_.empty()) return;
        std::filesystem::create_directories(log_directory_);
        std::ostringstream name;
        name << std::setw(6) << std::setfill('0') << command_number_ << ".log";
        auto path = log_directory_ / name.str();
        std::fstream opened(path, std::ios::in | std::ios::out | std::ios::binary | std::ios::trunc);
        if (!opened) throw std::runtime_error("Unable to create terminal command log");
        opened << "command: " << nlohmann::json(command).dump() << "\n";
        const auto reason_at = opened.tellp() + std::streamoff(sizeof("finish reason: ") - 1);
        opened << "finish reason: null  \n";
        const auto status_at = opened.tellp() + std::streamoff(sizeof("status: ") - 1);
        opened << "status: running  \n\noutput:\n";
        opened.flush();
        if (!opened) throw std::runtime_error("Unable to initialize terminal command log");
        active_log_ = std::move(opened);
        active_log_path_ = std::move(path);
        reason_position_ = reason_at;
        status_position_ = status_at;
    }
    void TerminalProcess::append_output_locked(std::string_view chunk, bool is_stderr)
    {
        if (chunk.empty()) return;
        if (!pty_) {
            constexpr std::size_t limit = 32768;
            const auto append_tail = [&](std::string& destination) {
                destination.append(chunk);
                if (destination.size() > limit) {
                    // Never cut into a UTF-8 continuation byte; result JSON
                    // must remain valid even after large Unicode outputs.
                    std::size_t cut = destination.size() - limit;
                    while (cut < destination.size()
                        && (static_cast<unsigned char>(destination[cut]) & 0xC0) == 0x80)
                        ++cut;
                    destination.erase(0, cut);
                    output_truncated_ = true;
                }
            };
            append_tail(output_tail_);
            append_tail(is_stderr ? stderr_tail_ : stdout_tail_);
        }
        if (active_log_.is_open()) {
            // The existing TerminalRun .log receives only the readable,
            // de-spun transcript. EventPort, model result fields and the live
            // delta callback below still receive the untouched chunk.
            const auto cleaned = run_log_filter_ ? run_log_filter_->feed(chunk) : std::string{};
            const std::string_view log_bytes = run_log_filter_ ? std::string_view(cleaned) : chunk;
            if (!log_bytes.empty()) {
                active_log_.seekp(0, std::ios::end);
                active_log_.write(log_bytes.data(), static_cast<std::streamsize>(log_bytes.size()));
                active_log_.flush();
                if (!active_log_) throw std::runtime_error("Unable to append terminal output log");
            }
        }
        if (live_output_) live_output_(id_, command_number_, chunk, false);
    }
    void TerminalProcess::run(std::stop_token stop) noexcept
    {
        try {
            request_.stop_token = stop;
            auto result = account_sandbox::run_native(request_);
            {
                std::lock_guard lock(mutex_);
                publish_utf8_locked({}, true);
                if (!pty_) publish_utf8_locked({}, true, true);
                runner_exit_ = result.exit_code;
                finish_command_locked(interrupted_ ? "Ctrl C" : "");
                if (result.error) {
                    result.error->data.push_back({{"stderr", std::move(result.stderr_text)}});
                    error_ = convert_error<Error>(std::move(*result.error));
                } else if (!result && !result.terminated_by_request) error_ = Error{"sessions_v2", "terminal_run",
                    result.started ? "process_exit" : "process_error",
                    result.started ? "Terminal launcher exited nonzero without an error frame"
                        : "Terminal process did not start",
                    {{{"started", result.started}, {"exit_code", result.exit_code},
                      {"stderr", std::move(result.stderr_text)}}}, {}};
                done_ = true;
            }
            wake_.notify_all();
            // Emit native completion only AFTER publishing done_ and the final
            // exit/error state. A listener can now read an authoritative status.
            if (live_output_) live_output_(id_, command_number_, {}, true);
            checked_port(event_port::Emit{"sessions_v2", event_port::Level::info, "terminal_exited", {}, status()});
        } catch (...) {
            {
                std::lock_guard lock(mutex_);
                try { finish_command_locked({}); } catch (...) {}
                auto error = exception_error("terminal_run", std::current_exception());
                if (error_) error.causes.push_back(std::move(*error_));
                error_ = std::move(error); done_ = true;
            }
            wake_.notify_all();
            try { if (live_output_) live_output_(id_, command_number_, {}, true); } catch (...) {}
        }
    }
    void TerminalProcess::await_start(std::uint32_t timeout_ms)
    {
        std::unique_lock lock(mutex_);
        const auto bound = (std::min)(timeout_ms, request_.startup_timeout_ms);
        const bool ready = wake_.wait_for(lock, std::chrono::milliseconds(bound),
            [&] { return started_ || done_ || process_.get_stop_token().stop_requested(); });
        if (error_ && !started_) throw ErrorException(Error(*error_));
        if (!ready) throw ErrorException(Error{"sessions_v2", "terminal_run", "timeout",
            "Terminal startup exceeded its timeout", {{{"terminalId", id_}, {"timeout_ms", bound}}}, {}});
        if (!started_) throw ErrorException(Error{"sessions_v2", "terminal_run", "cancelled",
            "Command process did not start", {{{"terminalId", id_}}}, {}});
    }
    nlohmann::json TerminalProcess::await_result(std::uint32_t yield_time_ms,
        std::stop_token request_stop)
    {
        std::unique_lock lock(mutex_);
        // run() publishes done_ only after the native runner returns and the
        // command log has been finalized. Its notify_all is the completion
        // signal; no polling or exit-code guessing is involved.
        wake_.wait_for(lock, request_stop, std::chrono::milliseconds(yield_time_ms),
            [&] { return done_; });
        if (request_stop.stop_requested())
            throw ErrorException(Error{"sessions_v2", "terminal_result_wait", "cancelled",
                "Session cancelled while awaiting native terminal completion", {}, {}});
        return locked_status();
    }
    void TerminalProcess::write_raw(std::string bytes)
    {
        if (!pty_) throw ErrorException(Error{"sessions_v2", "terminal_input", "validation_error",
            "Raw terminal input requires pty=true", {{{"terminalId", id_}}}, {}});
        if (bytes.empty())
            throw ErrorException(Error{"sessions_v2", "terminal_input", "validation_error",
                "Raw terminal input must not be empty", {{{"terminalId", id_}}}, {}});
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
        if (!pty_) throw ErrorException(Error{"sessions_v2", "terminal_resize", "validation_error",
            "Cannot resize a process without a PTY", {{{"terminalId", id_}}}, {}});
        send_control({account_sandbox::terminal_control_kind::resize, size}, timeout_ms);
    }
    void TerminalProcess::kill(std::uint32_t timeout_ms, bool interrupted)
    {
        if (!pty_) {
            std::unique_lock lock(mutex_);
            if (done_ || killed_) return;
            if (interrupted) interrupted_ = true;
            process_.request_stop();
            wake_.notify_all();
            const auto limit = (std::min)(timeout_ms, std::uint32_t{10000});
            if (!wake_.wait_for(lock, std::chrono::milliseconds(limit), [&] { return done_; }))
                throw ErrorException(Error{"sessions_v2", "terminal_kill", "timeout",
                    "Pipe process did not exit after cancellation",
                    {{{"terminalId", id_}, {"timeout_ms", limit}}}, {}});
            killed_ = true;
            if (error_ && error_->type != "cancelled")
                throw ErrorException(Error(*error_));
            return;
        }
        {
            std::lock_guard lock(mutex_);
            if (done_ || killed_) return;
            if (interrupted) interrupted_ = true;
        }
        send_control({account_sandbox::terminal_control_kind::kill, {0, 0}}, timeout_ms);
    }
    void TerminalProcess::cleanup_logs()
    {
        std::lock_guard lock(mutex_);
        active_log_.close();
        if (log_directory_.empty()) return;
        if (log_directory_.filename() != id_)
            throw ErrorException(Error{"sessions_v2", "terminal_log_cleanup", "permission_denied",
                "Terminal log directory does not match terminalId", {{{"terminalId", id_}}}, {}});
        std::error_code error;
        std::filesystem::remove_all(log_directory_, error);
        if (error) throw std::filesystem::filesystem_error("remove_all(terminal_logs)", log_directory_, error);
        active_log_path_.clear();
    }
    void TerminalProcess::send_control(account_sandbox::terminal_control instruction, std::uint32_t timeout_ms)
    {
        const bool killing = instruction.kind == account_sandbox::terminal_control_kind::kill;
        const auto operation = killing ? "terminal_kill" : "terminal_resize";
        auto control = std::make_shared<Control>(); control->instruction = instruction;
        std::unique_lock lock(mutex_);
        if (killing && (done_ || killed_)) return;
        if (error_) throw ErrorException(Error(*error_));
        if (closing_ || killed_ || done_) closed(id_);
        controls_.push_back(control); wake_.notify_all();
        const auto ready = [&] { return control->done || done_ || process_.get_stop_token().stop_requested(); };
        const bool received = timeout_ms == (std::numeric_limits<std::uint32_t>::max)()
            ? (wake_.wait(lock, ready), true) : wake_.wait_for(lock, std::chrono::milliseconds(timeout_ms), ready);
        if (control->error) throw ErrorException(Error(*control->error));
        if (control->done) {
            if (killing) {
                // The Job Object acknowledged termination, but the sandbox
                // thread can still be draining output and publishing its final
                // process result. Do not return a successful TerminalKill
                // while TerminalStatus can still report running=true.
                killed_ = true;
                const auto finished = [&] {
                    return done_ || process_.get_stop_token().stop_requested();
                };
                // Even an unlimited Session timeout must not stall Kill
                // forever when a broken PTY relay fails to close.
                const auto drain_timeout = (std::min)(timeout_ms, std::uint32_t{10000});
                if (!wake_.wait_for(lock, std::chrono::milliseconds(drain_timeout), finished))
                    throw ErrorException(Error{"sessions_v2", operation, "timeout",
                        "PTY kill was acknowledged but process completion was not observed",
                        {{{"terminalId", id_}, {"timeout_ms", drain_timeout},
                          {"termination_may_have_occurred", true}}}, {}});
                if (error_) throw ErrorException(Error(*error_));
                if (!done_) throw ErrorException(Error{"sessions_v2", operation, "cancelled",
                    "PTY owner stopped before confirming process exit",
                    {{{"terminalId", id_}, {"termination_may_have_occurred", true}}}, {}});
            }
            return;
        }
        if (killing && done_) return;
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
        // The native ConPTY started callback reports the trusted launcher
        // PID, not the PSEC shell PID. Make that identity explicit: this
        // number may remain in completed terminal history after the process
        // has exited and must not be treated as a live shell process.
        nlohmann::json result{{"terminalId", id_}, {"interactive", pty_}, {"pty", pty_}, {"pid", pid_},
            {"pidRole", pty_ ? "native_terminal_launcher" : "psec_process"}, {"running", started_ && !done_},
            {"status", done_ ? (killed_ ? "killed" : error_ ? "failed" : "exited")
                : killed_ ? "terminating" : started_ ? "running" : "starting"},
            {"killed", killed_},
            {"finishReason", done_ && interrupted_ ? nlohmann::json("Ctrl C") : nlohmann::json(nullptr)},
            {"cursor", cursor_}, {"commandId", command_number_},
            {"logPath", active_log_path_.empty() ? nlohmann::json(nullptr) : nlohmann::json(active_log_path_.string())},
            {"commandStatus", active_log_.is_open() ? "running" : "completed"},
            {"runnerExitCode", done_ ? nlohmann::json(runner_exit_) : nlohmann::json(nullptr)},
            {"exitCode", done_ && !killed_ && (!error_ || error_->type == "process_exit")
                ? nlohmann::json(runner_exit_) : nlohmann::json(nullptr)},
            {"error", error_ && !(killed_ && error_->type == "cancelled")
                ? nlohmann::json(*error_) : nlohmann::json(nullptr)}};
        if (!pty_) {
            result["output"] = output_tail_;
            result["stdout"] = stdout_tail_;
            result["stderr"] = stderr_tail_;
            result["outputTruncated"] = output_truncated_;
            // Keep a structured tool result, including exit code and running
            // state. The model may need both, not only the projected stdout.
            // The complete untruncated output remains in the command log.
        }
        return result;
    }
    nlohmann::json TerminalProcess::status() const { std::lock_guard lock(mutex_); return locked_status(); }
}
