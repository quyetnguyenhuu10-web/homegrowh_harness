#include "process.h"
#include "encoding.h"
#include <error/error.h>
#include <error/event_port.h>
namespace sessions_v2::detail
{
    account_sandbox::Result<std::optional<std::string>> TerminalProcess::input(void* raw, std::stop_token stop)
    {
        try {
            auto& self = *static_cast<TerminalProcess*>(raw);
            std::stop_callback notify(stop, [&] { self.wake_.notify_all(); });
            std::unique_lock lock(self.mutex_);
            self.wake_.wait(lock, [&] { return stop.stop_requested() || self.closing_ || !self.input_.empty(); });
            if (stop.stop_requested() || self.input_.empty())
                return account_sandbox::Result<std::optional<std::string>>::success({});
            auto frame = std::move(self.input_.front()); self.input_.pop_front();
            return account_sandbox::Result<std::optional<std::string>>::success(std::optional<std::string>(std::move(frame)));
        } catch (...) {
            return account_sandbox::Result<std::optional<std::string>>::failure(
                convert_error<account_sandbox::Error>(exception_error("terminal_input", std::current_exception())));
        }
    }
    account_sandbox::Result<void> TerminalProcess::output(void* raw, std::string_view chunk)
    {
        try {
            auto& self = *static_cast<TerminalProcess*>(raw);
            std::lock_guard lock(self.mutex_);
            self.output_.append(chunk);
            const auto start = self.cursor_;
            self.cursor_ += chunk.size();
            checked_port(event_port::Emit{"sessions_v2", event_port::Level::info, "terminal_output_delta", {},
                {{"terminalId", self.id_}, {"sequence", ++self.sequence_}, {"stream", "stdout"},
                    {"startCursor", start}, {"cursor", self.cursor_}, {"deltaBase64", terminal_base64(chunk)}}});
            // UI bytes are transient. Never copy them into the model/DB
            // history as part of live streaming.
            if (self.live_output_) self.live_output_(self.id_, chunk);
            return account_sandbox::Result<void>::success();
        } catch (...) {
            return account_sandbox::Result<void>::failure(
                convert_error<account_sandbox::Error>(exception_error("terminal_output", std::current_exception())));
        }
    }
    account_sandbox::Result<void> TerminalProcess::started(void* raw, std::uint32_t pid)
    {
        try {
            auto& self = *static_cast<TerminalProcess*>(raw);
            { std::lock_guard lock(self.mutex_); self.pid_ = pid; self.started_ = true; }
            self.wake_.notify_all();
            return account_sandbox::Result<void>::success();
        } catch (...) {
            return account_sandbox::Result<void>::failure(
                convert_error<account_sandbox::Error>(exception_error("terminal_started", std::current_exception())));
        }
    }
    account_sandbox::Result<std::optional<account_sandbox::terminal_control>> TerminalProcess::next_control(void* raw, std::stop_token stop)
    {
        try {
            auto& self = *static_cast<TerminalProcess*>(raw);
            std::stop_callback notify(stop, [&] { self.wake_.notify_all(); });
            std::unique_lock lock(self.mutex_);
            self.wake_.wait(lock, [&] { return stop.stop_requested() || self.closing_ || !self.controls_.empty(); });
            if (stop.stop_requested() || self.closing_)
                return account_sandbox::Result<std::optional<account_sandbox::terminal_control>>::success({});
            self.controlling_ = std::move(self.controls_.front()); self.controls_.pop_front();
            return account_sandbox::Result<std::optional<account_sandbox::terminal_control>>::success(
                std::optional<account_sandbox::terminal_control>(self.controlling_->instruction));
        } catch (...) {
            return account_sandbox::Result<std::optional<account_sandbox::terminal_control>>::failure(
                convert_error<account_sandbox::Error>(exception_error("terminal_control_input", std::current_exception())));
        }
    }
    account_sandbox::Result<void> TerminalProcess::controlled(void* raw, account_sandbox::Result<void>&& result)
    {
        try {
            auto& self = *static_cast<TerminalProcess*>(raw);
            { std::lock_guard lock(self.mutex_);
              if (!self.controlling_) throw ErrorException(Error{"sessions_v2", "terminal_control", "protocol_error",
                  "Unsolicited PTY control acknowledgement", {{{"terminalId", self.id_}}}, {}});
              if (result.error) self.controlling_->error = convert_error<Error>(std::move(*result.error));
              else if (!result) throw ErrorException(Error{"sessions_v2", "terminal_control", "protocol_error",
                  "Control acknowledgement returned no value or error", {}, {}});
              self.controlling_->done = true; self.controlling_.reset(); }
            self.wake_.notify_all();
            return account_sandbox::Result<void>::success();
        } catch (...) {
            return account_sandbox::Result<void>::failure(
                convert_error<account_sandbox::Error>(exception_error("terminal_control_output", std::current_exception())));
        }
    }
}
