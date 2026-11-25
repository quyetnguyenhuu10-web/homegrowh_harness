#include "process.h"
#include <error/error.shared_leaf.h>
#include <chrono>
#include <algorithm>
#include <iomanip>
#include <sstream>
#include <limits>
namespace sessions_v2::detail
{
std::string terminal_base64(std::string_view bytes)
{
    constexpr char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string result;
    result.reserve((bytes.size() + 2) / 3 * 4);
    for (std::size_t i = 0; i < bytes.size(); i += 3)
    {
        const auto a = static_cast<unsigned char>(bytes[i]);
        const auto b = i + 1 < bytes.size() ? static_cast<unsigned char>(bytes[i + 1]) : 0;
        const auto c = i + 2 < bytes.size() ? static_cast<unsigned char>(bytes[i + 2]) : 0;
        result.push_back(alphabet[a >> 2]);
        result.push_back(alphabet[((a & 3) << 4) | (b >> 4)]);
        result.push_back(i + 1 < bytes.size() ? alphabet[((b & 15) << 2) | (c >> 6)] : '=');
        result.push_back(i + 2 < bytes.size() ? alphabet[c & 63] : '=');
    }
    return result;
}

namespace
{
[[noreturn]] void closed(std::string_view id)
{
    throw ErrorException(Error{"sessions_v2",
                               "terminal_control",
                               "state_error",
                               "Terminal input is closed",
                               {{{"terminalId", id}}},
                               {}});
}
} // namespace
TerminalProcess::TerminalProcess(EventPortCapabilities port, std::string&& id, account_sandbox::native_request&& launch_request,
                                 std::stop_token close_token, OutputSink live_output,
                                 const std::filesystem::path& log_directory, std::string command,
                                 bool unrestricted, NativeRunner sandboxed_runner,
                                 NativeRunner unsandboxed_runner)
    : port_(port), request_(std::move(launch_request)), id_(std::move(id)), live_output_(std::move(live_output)),
      log_directory_(log_directory), unrestricted_(unrestricted),
      sandboxed_runner_(sandboxed_runner), unsandboxed_runner_(unsandboxed_runner)
{
    if (!sandboxed_runner_ || !unsandboxed_runner_)
        throw std::logic_error("Native terminal runner authority is required");
    if (!request_.terminal)
        throw ErrorException(Error{"sessions_v2",
                                   "terminal_run",
                                   "validation_error",
                                   "Terminal requires native stream settings",
                                   {},
                                   {}});
    pty_ = request_.terminal->size.columns != 0;
    if (command.empty())
        throw ErrorException(Error{"sessions_v2",
                                   "terminal_run",
                                   "validation_error",
                                   "Command text and positive command ID are required",
                                   {},
                                   {}});
    // A terminal is created by TerminalRun (command 1); each TerminalWrite
    // starts a later, independently numbered command. Do not alter those
    // command logs or any raw UI/DB/event stream.
    run_log_filter_.emplace();
    start_command_locked(command);
    // Non-interactive pipe commands receive EOF on stdin, like Codex
    // one-shot execution. PTY commands retain interactive raw input.
    if (pty_)
        request_.stdin_source = {this, &input};
    request_.stdout_sink = {this, &output};
    if (!pty_)
        request_.stderr_sink = {this, &pipe_stderr};
    request_.terminal->started = {this, &started};
    if (pty_)
    {
        request_.terminal->control_source = {this, &next_control};
        request_.terminal->control_sink = {this, &controlled};
    }
    process_ = std::jthread([this](std::stop_token stop) { run(stop); });
    close_callback_.emplace(close_token, std::function<void()>(
                                             [this]
                                             {
                                                 process_.request_stop();
                                                 wake_.notify_all();
                                             }));
}
TerminalProcess::~TerminalProcess()
{
    close_callback_.reset();
    process_.request_stop();
    wake_.notify_all();
    if (process_.joinable())
        process_.join();
    std::lock_guard lock(mutex_);
    active_log_.close();
}
void TerminalProcess::finish_command_locked(std::string_view reason)
{
    if (!active_log_.is_open())
        return;
    active_log_.seekp(0, std::ios::end);
    if (run_log_filter_)
    {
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
    if (!active_log_)
        throw std::runtime_error("Unable to finalize terminal command log");
    active_log_.close();
}
void TerminalProcess::start_command_locked(const std::string& command)
{
    if (log_directory_.empty())
        return;
    std::filesystem::create_directories(log_directory_);
    auto path = log_directory_ / "terminal.log";
    std::fstream opened(path, std::ios::in | std::ios::out | std::ios::binary | std::ios::trunc);
    if (!opened)
        throw std::runtime_error("Unable to create terminal command log");
    opened << "command: " << nlohmann::json(command).dump() << "\n";
    const auto reason_at = opened.tellp() + std::streamoff(sizeof("finish reason: ") - 1);
    opened << "finish reason: null  \n";
    const auto status_at = opened.tellp() + std::streamoff(sizeof("status: ") - 1);
    opened << "status: running  \n\noutput:\n";
    opened.flush();
    if (!opened)
        throw std::runtime_error("Unable to initialize terminal command log");
    active_log_ = std::move(opened);
    active_log_path_ = std::move(path);
    reason_position_ = reason_at;
    status_position_ = status_at;
}
void TerminalProcess::append_output_locked(std::string_view chunk, bool is_stderr)
{
    if (chunk.empty())
        return;
    if (!pty_)
    {
        constexpr std::size_t limit = 32768;
        const auto append_tail = [&](std::string& destination)
        {
            destination.append(chunk);
            if (destination.size() > limit)
            {
                // Never cut into a UTF-8 continuation byte; result JSON
                // must remain valid even after large Unicode outputs.
                std::size_t cut = destination.size() - limit;
                while (cut < destination.size() &&
                       (static_cast<unsigned char>(destination[cut]) & 0xC0) == 0x80)
                    ++cut;
                destination.erase(0, cut);
                output_truncated_ = true;
            }
        };
        append_tail(output_tail_);
        append_tail(is_stderr ? stderr_tail_ : stdout_tail_);
    }
    if (active_log_.is_open())
    {
        // The existing TerminalRun .log receives only the readable,
        // de-spun transcript. EventPort, model result fields and the live
        // delta callback below still receive the untouched chunk.
        const auto cleaned = run_log_filter_ ? run_log_filter_->feed(chunk) : std::string{};
        const std::string_view log_bytes = run_log_filter_ ? std::string_view(cleaned) : chunk;
        if (!log_bytes.empty())
        {
            active_log_.seekp(0, std::ios::end);
            active_log_.write(log_bytes.data(), static_cast<std::streamsize>(log_bytes.size()));
            active_log_.flush();
            if (!active_log_)
                throw std::runtime_error("Unable to append terminal output log");
        }
    }
    if (live_output_)
        live_output_(id_, chunk, false, {});
}
void TerminalProcess::run(std::stop_token stop) noexcept
{
    CompletionTimes completion_times;
    bool completion_published = false;
    try
    {
        request_.stop_token = stop;
        auto result = unrestricted_ ? unsandboxed_runner_(request_)
                                    : sandboxed_runner_(request_);
        // Capture the runner's actual return before log finalization or RAM
        // backpressure can delay publishing its completion.
        const auto finished = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();
        const bool command_exited =
            result.started && result.error && result.error->source == "account_sandbox" &&
            result.error->operation == "process" && result.error->type == "process_exit" &&
            result.error->message == "Child exited nonzero";
        {
            std::lock_guard lock(mutex_);
            // Some runner failures explicitly leave the process state
            // uncertain. Only an observed exit or acknowledged termination
            // establishes a finished timestamp.
            if (result.started && started_at_ms_ &&
                (!result.error || command_exited || result.terminated_by_request))
            {
                finished_at_ms_ = finished;
                constexpr std::int64_t max_safe_ms = 9007199254740991LL;
                if (*started_at_ms_ > 0 && *started_at_ms_ <= finished && finished <= max_safe_ms)
                    completion_times = std::pair{*started_at_ms_, static_cast<std::int64_t>(finished)};
            }
            publish_utf8_locked({}, true);
            if (!pty_)
                publish_utf8_locked({}, true, true);
            runner_exit_ = result.exit_code;
            finish_command_locked(interrupted_ ? "Ctrl C" : "");
            // A stop request racing a naturally completed command is not
            // an accepted early finish. The native runner alone decides
            // whether cancellation actually interrupted execution.
            stopped_by_user_ =
                early_finish_requested_ &&
                (result.terminated_by_request || (result.error && result.error->type == "cancelled"));
            // A process exit status belongs to the command's result, not
            // the tool transport. A completed pytest/cmake/script command
            // with exit 1/2/etc must still deliver stdout, stderr, log and
            // exitCode to the model. Only actual launch/sandbox/control
            // failures belong in the error envelope.
            if (result.error && !command_exited && !(stopped_by_user_ && result.error->type == "cancelled"))
            {
                result.error->data.push_back({{"stderr", std::move(result.stderr_text)}});
                error_ = convert_error<Error>(std::move(*result.error));
            }
            else if (!result.started && !result.terminated_by_request)
                error_ = Error{"sessions_v2",
                               "terminal_run",
                               "process_error",
                               "Terminal process did not start",
                               {{{"started", result.started},
                                 {"exit_code", result.exit_code},
                                 {"stderr", std::move(result.stderr_text)}}},
                               {}};
            done_ = true;
        }
        wake_.notify_all();
        // Emit native completion only AFTER publishing done_ and the final
        // exit/error state. A listener can now read an authoritative status.
        if (live_output_)
        {
            live_output_(id_, {}, true, completion_times);
            completion_published = true;
        }
        checked_port(port_,
            event_port::Emit{"sessions_v2", event_port::Level::info, "terminal_exited", {}, status()});
    }
    catch (...)
    {
        {
            std::lock_guard lock(mutex_);
            try
            {
                finish_command_locked({});
            }
            catch (...)
            {
            }
            auto error = exception_error("terminal_run", std::current_exception());
            if (error_)
                error.causes.push_back(std::move(*error_));
            error_ = std::move(error);
            done_ = true;
        }
        wake_.notify_all();
        try
        {
            if (live_output_ && !completion_published)
                live_output_(id_, {}, true, completion_times);
        }
        catch (...)
        {
        }
    }
}
void TerminalProcess::await_start(std::uint32_t timeout_ms)
{
    std::unique_lock lock(mutex_);
    const auto bound = (std::min)(timeout_ms, request_.startup_timeout_ms);
    const bool ready =
        wake_.wait_for(lock, std::chrono::milliseconds(bound),
                       [&] { return started_ || done_ || process_.get_stop_token().stop_requested(); });
    if (error_ && !started_)
        throw ErrorException(Error(*error_));
    if (!ready)
        throw ErrorException(Error{"sessions_v2",
                                   "terminal_run",
                                   "timeout",
                                   "Terminal startup exceeded its timeout",
                                   {{{"terminalId", id_}, {"timeout_ms", bound}}},
                                   {}});
    if (!started_)
        throw ErrorException(Error{"sessions_v2",
                                   "terminal_run",
                                   "cancelled",
                                   "Command process did not start",
                                   {{{"terminalId", id_}}},
                                   {}});
}
nlohmann::json TerminalProcess::await_result(std::uint32_t yield_time_ms, std::stop_token request_stop)
{
    std::unique_lock lock(mutex_);
    // run() publishes done_ only after the native runner returns and the
    // command log has been finalized. Its notify_all is the completion
    // signal; no polling or exit-code guessing is involved.
    wake_.wait_for(lock, request_stop, std::chrono::milliseconds(yield_time_ms), [&] { return done_; });
    if (request_stop.stop_requested())
        throw ErrorException(Error{"sessions_v2",
                                   "terminal_result_wait",
                                   "cancelled",
                                   "Session cancelled while awaiting native terminal completion",
                                   {},
                                   {}});
    return locked_status();
}
void TerminalProcess::write_raw(std::string bytes)
{
    if (!pty_)
        throw ErrorException(Error{"sessions_v2",
                                   "terminal_input",
                                   "validation_error",
                                   "Raw terminal input requires pty=true",
                                   {{{"terminalId", id_}}},
                                   {}});
    if (bytes.empty())
        throw ErrorException(Error{"sessions_v2",
                                   "terminal_input",
                                   "validation_error",
                                   "Raw terminal input must not be empty",
                                   {{{"terminalId", id_}}},
                                   {}});
    {
        std::lock_guard lock(mutex_);
        if (error_)
            throw ErrorException(Error(*error_));
        if (closing_ || killed_ || done_)
            closed(id_);
        input_.push_back(std::move(bytes));
    }
    wake_.notify_all();
}
void TerminalProcess::close_input()
{
    {
        std::lock_guard lock(mutex_);
        closing_ = true;
    }
    wake_.notify_all();
}
void TerminalProcess::resize(account_sandbox::terminal_size size, std::uint32_t timeout_ms)
{
    if (!pty_)
        throw ErrorException(Error{"sessions_v2",
                                   "terminal_resize",
                                   "validation_error",
                                   "Cannot resize a process without a PTY",
                                   {{{"terminalId", id_}}},
                                   {}});
    send_control({account_sandbox::terminal_control_kind::resize, size}, timeout_ms);
}
void TerminalProcess::kill(std::uint32_t timeout_ms, bool interrupted)
{
    if (!pty_)
    {
        std::unique_lock lock(mutex_);
        if (done_ || killed_)
            return;
        if (interrupted)
            interrupted_ = true;
        process_.request_stop();
        wake_.notify_all();
        const auto limit = (std::min)(timeout_ms, std::uint32_t{10000});
        if (!wake_.wait_for(lock, std::chrono::milliseconds(limit), [&] { return done_; }))
            throw ErrorException(Error{"sessions_v2",
                                       "terminal_kill",
                                       "timeout",
                                       "Pipe process did not exit after cancellation",
                                       {{{"terminalId", id_}, {"timeout_ms", limit}}},
                                       {}});
        killed_ = true;
        if (error_ && error_->type != "cancelled")
            throw ErrorException(Error(*error_));
        return;
    }
    {
        std::lock_guard lock(mutex_);
        if (done_ || killed_)
            return;
        if (interrupted)
            interrupted_ = true;
    }
    send_control({account_sandbox::terminal_control_kind::kill, {0, 0}}, timeout_ms);
}
nlohmann::json TerminalProcess::finish_early(std::optional<std::string> message, std::uint32_t timeout_ms)
{
    std::unique_lock lock(mutex_);
    if (pty_)
        throw ErrorException(Error{"sessions_v2",
                                   "terminal_finish_early",
                                   "validation_error",
                                   "Early finish requires pty=false",
                                   {{{"terminalId", id_}}},
                                   {}});
    if (!early_finish_requested_)
    {
        if (done_ || killed_ || process_.get_stop_token().stop_requested())
            throw ErrorException(Error{"sessions_v2",
                                       "terminal_finish_early",
                                       "state_error",
                                       "Terminal command has already finished or is stopping",
                                       {{{"terminalId", id_}}},
                                       {}});
        early_finish_requested_ = true;
        user_message_ = std::move(message);
        process_.request_stop();
        wake_.notify_all();
    }
    // Wait for the runner and its stdout/stderr sinks to finish. Unlike
    // TerminalKill, this action does not discard the command log.
    const auto limit = (std::min)(timeout_ms, std::uint32_t{10000});
    if (!wake_.wait_for(lock, std::chrono::milliseconds(limit), [&] { return done_; }))
        throw ErrorException(Error{"sessions_v2",
                                   "terminal_finish_early",
                                   "timeout",
                                   "Pipe process did not finish after user stop request",
                                   {{{"terminalId", id_}, {"timeout_ms", limit}}},
                                   {}});
    if (!stopped_by_user_)
        throw ErrorException(Error{"sessions_v2",
                                   "terminal_finish_early",
                                   "state_error",
                                   "Terminal command completed before early finish took effect",
                                   {{{"terminalId", id_}}},
                                   {}});
    return locked_status();
}
void TerminalProcess::cleanup_logs()
{
    std::lock_guard lock(mutex_);
    active_log_.close();
    if (log_directory_.empty())
        return;
    if (log_directory_.filename() != id_)
        throw ErrorException(Error{"sessions_v2",
                                   "terminal_log_cleanup",
                                   "permission_denied",
                                   "Terminal log directory does not match terminalId",
                                   {{{"terminalId", id_}}},
                                   {}});
    std::error_code error;
    std::filesystem::remove_all(log_directory_, error);
    if (error)
        throw std::filesystem::filesystem_error("remove_all(terminal_logs)", log_directory_, error);
    active_log_path_.clear();
}
void TerminalProcess::send_control(account_sandbox::terminal_control instruction, std::uint32_t timeout_ms)
{
    const bool killing = instruction.kind == account_sandbox::terminal_control_kind::kill;
    const auto operation = killing ? "terminal_kill" : "terminal_resize";
    auto control = std::make_shared<Control>();
    control->instruction = instruction;
    std::unique_lock lock(mutex_);
    if (killing && (done_ || killed_))
        return;
    if (error_)
        throw ErrorException(Error(*error_));
    if (closing_ || killed_ || done_)
        closed(id_);
    controls_.push_back(control);
    wake_.notify_all();
    const auto ready = [&] { return control->done || done_ || process_.get_stop_token().stop_requested(); };
    const bool received = timeout_ms == (std::numeric_limits<std::uint32_t>::max)()
                              ? (wake_.wait(lock, ready), true)
                              : wake_.wait_for(lock, std::chrono::milliseconds(timeout_ms), ready);
    if (control->error)
        throw ErrorException(Error(*control->error));
    if (control->done)
    {
        if (killing)
        {
            // The Job Object acknowledged termination, but the sandbox
            // thread can still be draining output and publishing its final
            // process result. Do not return a successful TerminalKill
            // while TerminalStatus can still report running=true.
            killed_ = true;
            const auto finished = [&] { return done_ || process_.get_stop_token().stop_requested(); };
            // Even an unlimited Session timeout must not stall Kill
            // forever when a broken PTY relay fails to close.
            const auto drain_timeout = (std::min)(timeout_ms, std::uint32_t{10000});
            if (!wake_.wait_for(lock, std::chrono::milliseconds(drain_timeout), finished))
                throw ErrorException(
                    Error{"sessions_v2",
                          operation,
                          "timeout",
                          "PTY kill was acknowledged but process completion was not observed",
                          {{{"terminalId", id_},
                            {"timeout_ms", drain_timeout},
                            {"termination_may_have_occurred", true}}},
                          {}});
            if (error_)
                throw ErrorException(Error(*error_));
            if (!done_)
                throw ErrorException(Error{"sessions_v2",
                                           operation,
                                           "cancelled",
                                           "PTY owner stopped before confirming process exit",
                                           {{{"terminalId", id_}, {"termination_may_have_occurred", true}}},
                                           {}});
        }
        return;
    }
    if (killing && done_)
        return;
    if (error_)
        throw ErrorException(Error(*error_));
    if (!received)
        throw ErrorException(Error{
            "sessions_v2",
            operation,
            "timeout",
            "PTY control acknowledgement exceeded its timeout",
            {{{"terminalId", id_}, {"timeout_ms", timeout_ms}, {"termination_may_have_occurred", killing}}},
            {}});
    if (killing)
        throw ErrorException(Error{"sessions_v2",
                                   operation,
                                   "state_error",
                                   "PTY exited before kill acknowledgement",
                                   {{{"terminalId", id_}, {"termination_may_have_occurred", true}}},
                                   {}});
    closed(id_);
}
nlohmann::json TerminalProcess::locked_status() const
{
    // The native ConPTY started callback reports the trusted launcher
    // PID, not the PSEC shell PID. Make that identity explicit: this
    // number may remain in completed terminal history after the process
    // has exited and must not be treated as a live shell process.
    nlohmann::json result{
        {"terminalId", id_},
        {"interactive", pty_},
        {"pty", pty_},
        {"pid", pid_},
        {"pidRole", pty_            ? "native_terminal_launcher"
                    : unrestricted_ ? "native_process"
                                    : "psec_process"},
        {"sandbox", !unrestricted_},
        {"running", started_ && !done_},
        {"status", done_                                ? (killed_            ? "killed"
                                                           : stopped_by_user_ ? "stopped_by_user"
                                                           : error_           ? "failed"
                                                                              : "exited")
                   : killed_ || early_finish_requested_ ? "terminating"
                   : started_                           ? "running"
                                                        : "starting"},
        {"killed", killed_},
        {"finishReason", done_ && interrupted_ ? nlohmann::json("Ctrl C") : nlohmann::json(nullptr)},
        {"cursor", cursor_},
        {"logPath",
         active_log_path_.empty() ? nlohmann::json(nullptr) : nlohmann::json(active_log_path_.string())},
        {"commandStatus", active_log_.is_open() ? "running" : "completed"},
        {"runnerExitCode", done_ ? nlohmann::json(runner_exit_) : nlohmann::json(nullptr)},
        {"exitCode", done_ && !killed_ && !stopped_by_user_ && !error_ ? nlohmann::json(runner_exit_)
                                                                       : nlohmann::json(nullptr)},
        {"error", error_ && !(killed_ && error_->type == "cancelled") ? nlohmann::json(*error_)
                                                                      : nlohmann::json(nullptr)}};
    if (started_at_ms_)
        result["startedAtMs"] = *started_at_ms_;
    if (finished_at_ms_ && started_at_ms_ && *started_at_ms_ > 0 &&
        *started_at_ms_ <= *finished_at_ms_ && *finished_at_ms_ <= 9007199254740991LL)
        result["finishedAtMs"] = *finished_at_ms_;
    if (!pty_)
    {
        if (stopped_by_user_ && user_message_)
            result["userMessage"] = *user_message_;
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
nlohmann::json TerminalProcess::status() const
{
    std::lock_guard lock(mutex_);
    return locked_status();
}
} // namespace sessions_v2::detail

namespace sessions_v2::detail
{
namespace
{
// ConPTY emits UTF-8, but a pipe read can split one Unicode scalar
// across multiple callbacks. Reject malformed UTF-8 at this ingress
// (U+FFFD), preserving already-valid bytes without transcoding.
std::string decode_console_utf8(std::string& pending, std::string_view chunk, bool flush)
{
    std::string input = std::move(pending);
    pending.clear();
    input.append(chunk);
    std::string result;
    result.reserve(input.size());
    constexpr std::string_view replacement = "\xEF\xBF\xBD";
    for (std::size_t i = 0; i < input.size();)
    {
        const auto start = static_cast<unsigned char>(input[i]);
        if (start < 0x80)
        {
            result.push_back(input[i++]);
            continue;
        }
        const std::size_t width = start >= 0xC2 && start <= 0xDF   ? 2
                                  : start >= 0xE0 && start <= 0xEF ? 3
                                  : start >= 0xF0 && start <= 0xF4 ? 4
                                                                   : 0;
        if (!width)
        {
            result.append(replacement);
            ++i;
            continue;
        }
        if (input.size() - i < width)
        {
            if (flush)
                result.append(replacement);
            else
                pending.assign(input.data() + i, input.size() - i);
            break;
        }
        const auto second = static_cast<unsigned char>(input[i + 1]);
        bool valid = second >= 0x80 && second <= 0xBF;
        if (start == 0xE0)
            valid = second >= 0xA0 && second <= 0xBF;
        if (start == 0xED)
            valid = second >= 0x80 && second <= 0x9F;
        if (start == 0xF0)
            valid = second >= 0x90 && second <= 0xBF;
        if (start == 0xF4)
            valid = second >= 0x80 && second <= 0x8F;
        for (std::size_t part = 2; part < width && valid; ++part)
        {
            const auto next = static_cast<unsigned char>(input[i + part]);
            valid = next >= 0x80 && next <= 0xBF;
        }
        if (!valid)
        {
            result.append(replacement);
            ++i;
            continue;
        }
        result.append(input, i, width);
        i += width;
    }
    return result;
}
} // namespace
void TerminalProcess::publish_utf8_locked(std::string_view chunk, bool flush, bool is_stderr)
{
    const auto bytes = decode_console_utf8(is_stderr ? stderr_utf8_pending_ : utf8_pending_, chunk, flush);
    if (bytes.empty())
        return;
    append_output_locked(bytes, is_stderr);
    const auto start = cursor_;
    cursor_ += bytes.size();
    checked_port(port_, event_port::Emit{"sessions_v2",
                                  event_port::Level::info,
                                  "terminal_output_delta",
                                  {},
                                  {{"terminalId", id_},
                                   {"sequence", ++sequence_},
                                   {"stream", is_stderr ? "stderr" : "stdout"},
                                   {"startCursor", start},
                                   {"cursor", cursor_},
                                   {"deltaBase64", terminal_base64(bytes)}}});
    // Command-scoped UI delivery happens where the log appends its bytes.
    // Completion is observed from the process handle, never PTY text.
}
account_sandbox::Result<std::optional<std::string>> TerminalProcess::input(void* raw, std::stop_token stop)
{
    try
    {
        auto& self = *static_cast<TerminalProcess*>(raw);
        std::stop_callback notify(stop, [&] { self.wake_.notify_all(); });
        std::unique_lock lock(self.mutex_);
        self.wake_.wait(lock, [&] { return stop.stop_requested() || self.closing_ || !self.input_.empty(); });
        if (stop.stop_requested() || self.input_.empty())
            return account_sandbox::Result<std::optional<std::string>>::success({});
        auto frame = std::move(self.input_.front());
        self.input_.pop_front();
        return account_sandbox::Result<std::optional<std::string>>::success(
            std::optional<std::string>(std::move(frame)));
    }
    catch (...)
    {
        return account_sandbox::Result<std::optional<std::string>>::failure(
            convert_error<account_sandbox::Error>(
                exception_error("terminal_input", std::current_exception())));
    }
}
account_sandbox::Result<void> TerminalProcess::output(void* raw, std::string_view chunk)
{
    try
    {
        auto& self = *static_cast<TerminalProcess*>(raw);
        std::lock_guard lock(self.mutex_);
        self.publish_utf8_locked(chunk, false);
        return account_sandbox::Result<void>::success();
    }
    catch (...)
    {
        return account_sandbox::Result<void>::failure(convert_error<account_sandbox::Error>(
            exception_error("terminal_output", std::current_exception())));
    }
}
account_sandbox::Result<void> TerminalProcess::pipe_stderr(void* raw, std::string_view chunk)
{
    try
    {
        auto& self = *static_cast<TerminalProcess*>(raw);
        std::lock_guard lock(self.mutex_);
        self.publish_utf8_locked(chunk, false, true);
        return account_sandbox::Result<void>::success();
    }
    catch (...)
    {
        return account_sandbox::Result<void>::failure(convert_error<account_sandbox::Error>(
            exception_error("terminal_stderr", std::current_exception())));
    }
}
account_sandbox::Result<void> TerminalProcess::started(void* raw, std::uint32_t pid)
{
    try
    {
        auto& self = *static_cast<TerminalProcess*>(raw);
        {
            std::lock_guard lock(self.mutex_);
            self.pid_ = pid;
            self.started_ = true;
            self.started_at_ms_ = std::chrono::duration_cast<std::chrono::milliseconds>(
                                      std::chrono::system_clock::now().time_since_epoch()).count();
        }
        self.wake_.notify_all();
        return account_sandbox::Result<void>::success();
    }
    catch (...)
    {
        return account_sandbox::Result<void>::failure(convert_error<account_sandbox::Error>(
            exception_error("terminal_started", std::current_exception())));
    }
}
account_sandbox::Result<std::optional<account_sandbox::terminal_control>>
TerminalProcess::next_control(void* raw, std::stop_token stop)
{
    try
    {
        auto& self = *static_cast<TerminalProcess*>(raw);
        std::stop_callback notify(stop, [&] { self.wake_.notify_all(); });
        std::unique_lock lock(self.mutex_);
        self.wake_.wait(lock,
                        [&] { return stop.stop_requested() || self.closing_ || !self.controls_.empty(); });
        if (stop.stop_requested() || self.closing_)
            return account_sandbox::Result<std::optional<account_sandbox::terminal_control>>::success({});
        self.controlling_ = std::move(self.controls_.front());
        self.controls_.pop_front();
        return account_sandbox::Result<std::optional<account_sandbox::terminal_control>>::success(
            std::optional<account_sandbox::terminal_control>(self.controlling_->instruction));
    }
    catch (...)
    {
        return account_sandbox::Result<std::optional<account_sandbox::terminal_control>>::failure(
            convert_error<account_sandbox::Error>(
                exception_error("terminal_control_input", std::current_exception())));
    }
}
account_sandbox::Result<void> TerminalProcess::controlled(void* raw, account_sandbox::Result<void>&& result)
{
    try
    {
        auto& self = *static_cast<TerminalProcess*>(raw);
        {
            std::lock_guard lock(self.mutex_);
            if (!self.controlling_)
                throw ErrorException(Error{"sessions_v2",
                                           "terminal_control",
                                           "protocol_error",
                                           "Unsolicited PTY control acknowledgement",
                                           {{{"terminalId", self.id_}}},
                                           {}});
            if (result.error)
                self.controlling_->error = convert_error<Error>(std::move(*result.error));
            else if (!result)
                throw ErrorException(Error{"sessions_v2",
                                           "terminal_control",
                                           "protocol_error",
                                           "Control acknowledgement returned no value or error",
                                           {},
                                           {}});
            self.controlling_->done = true;
            self.controlling_.reset();
        }
        self.wake_.notify_all();
        return account_sandbox::Result<void>::success();
    }
    catch (...)
    {
        return account_sandbox::Result<void>::failure(convert_error<account_sandbox::Error>(
            exception_error("terminal_control_output", std::current_exception())));
    }
}
} // namespace sessions_v2::detail

namespace sessions_v2::detail
{
namespace
{
bool has_prefix(std::string_view text, std::string_view prefix)
{
    return text.size() >= prefix.size() && text.substr(0, prefix.size()) == prefix;
}

std::string without_spinner(std::string_view line, bool& spinner)
{
    static constexpr std::string_view frames[] = {"⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇",
                                                  "⠏", "⣾", "⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷",
                                                  "◐", "◓", "◑", "◒", "◴", "◷", "◶", "◵"};
    spinner = false;
    auto start = line.find_first_not_of(" \t");
    if (start == std::string_view::npos)
        return {};
    const auto content = line.substr(start);
    if (content.size() == 1 &&
        (content[0] == '|' || content[0] == '/' || content[0] == '-' || content[0] == '\\'))
    {
        spinner = true;
        return {};
    }
    for (const auto frame : frames)
    {
        if (!has_prefix(content, frame))
            continue;
        const auto rest = content.substr(frame.size());
        if (!rest.empty() && rest.front() != ' ' && rest.front() != '\t')
            continue;
        spinner = true;
        const auto first = rest.find_first_not_of(" \t");
        return first == std::string_view::npos ? std::string{} : std::string(rest.substr(first));
    }
    return std::string(line);
}

void backspace_utf8(std::string& text)
{
    if (text.empty())
        return;
    do
    {
        text.pop_back();
    } while (!text.empty() && (static_cast<unsigned char>(text.back()) & 0xc0) == 0x80);
}
} // namespace

void TerminalLogTextFilter::finish_line(std::string& output)
{
    bool spinner = false;
    auto line = without_spinner(line_, spinner);
    // A common spinner prints each animation frame with a newline rather
    // than carriage return. Keep its useful label only once.
    if (!line.empty() && !(spinner && last_was_spinner_ && line == last_line_))
    {
        output += line;
        output.push_back('\n');
        last_line_ = std::move(line);
    }
    else if (!spinner && line.empty())
    {
        output.push_back('\n');
        last_line_.clear();
    }
    last_was_spinner_ = spinner;
    line_.clear();
}

void TerminalLogTextFilter::append_character(char ch, std::string& output)
{
    if (ch == '\r')
    {
        // Defer the decision until the next byte: CRLF is a normal
        // newline, whereas CR followed by text redraws a progress row.
        pending_cr_ = true;
    }
    else if (ch == '\n')
    {
        finish_line(output);
    }
    else if (ch == '\b' || ch == 0x7f)
    {
        backspace_utf8(line_);
    }
    else if (static_cast<unsigned char>(ch) >= 0x20 || ch == '\t')
    {
        line_.push_back(ch);
        // Bound a command printing a huge unbroken line. Regular lines
        // stay buffered until newline so repeated spinner frames vanish.
        if (line_.size() >= 65536)
        {
            output += line_;
            line_.clear();
        }
    }
}

std::string TerminalLogTextFilter::feed(std::string_view bytes)
{
    std::string result;
    for (const char ch : bytes)
    {
        if (pending_cr_)
        {
            pending_cr_ = false;
            if (ch == '\n' && escape_ == Escape::none)
            {
                finish_line(result);
                continue;
            }
            line_.clear();
        }
        switch (escape_)
        {
        case Escape::none:
            if (ch == '\x1b')
                escape_ = Escape::start;
            else
                append_character(ch, result);
            break;
        case Escape::start:
            if (ch == '[')
            {
                csi_.clear();
                escape_ = Escape::csi;
            }
            else if (ch == ']')
                escape_ = Escape::osc;
            else if (ch == 'P' || ch == '_' || ch == '^' || ch == 'X')
                escape_ = Escape::control_string;
            else
                escape_ = Escape::none;
            break;
        case Escape::csi:
            if (ch >= '@' && ch <= '~')
            {
                if (ch == 'K' && (csi_.empty() || csi_ == "0" || csi_ == "2"))
                    line_.clear();
                if (ch == 'G' || ch == 'F')
                    line_.clear();
                csi_.clear();
                escape_ = Escape::none;
            }
            else if (csi_.size() < 64)
                csi_.push_back(ch);
            else
            {
                csi_.clear();
                escape_ = Escape::none;
            }
            break;
        case Escape::osc:
            if (ch == '\x07')
                escape_ = Escape::none;
            else if (ch == '\x1b')
                escape_ = Escape::osc_esc;
            break;
        case Escape::osc_esc:
            escape_ = ch == '\\' ? Escape::none : (ch == '\x1b' ? Escape::osc_esc : Escape::osc);
            break;
        case Escape::control_string:
            if (ch == '\x1b')
                escape_ = Escape::control_esc;
            break;
        case Escape::control_esc:
            escape_ =
                ch == '\\' ? Escape::none : (ch == '\x1b' ? Escape::control_esc : Escape::control_string);
            break;
        }
    }
    return result;
}

std::string TerminalLogTextFilter::finish()
{
    // An unterminated progress frame can still be the final useful output.
    std::string result;
    if (!line_.empty())
        finish_line(result);
    pending_cr_ = false;
    escape_ = Escape::none;
    csi_.clear();
    return result;
}
} // namespace sessions_v2::detail
