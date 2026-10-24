#include "process.h"
#include "encoding.h"
#include <error/error.shared_leaf.h>
#include <error/event_port.h>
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
            for (std::size_t i = 0; i < input.size();) {
                const auto start = static_cast<unsigned char>(input[i]);
                if (start < 0x80) { result.push_back(input[i++]); continue; }
                const std::size_t width = start >= 0xC2 && start <= 0xDF ? 2
                    : start >= 0xE0 && start <= 0xEF ? 3
                    : start >= 0xF0 && start <= 0xF4 ? 4 : 0;
                if (!width) { result.append(replacement); ++i; continue; }
                if (input.size() - i < width) {
                    if (flush) result.append(replacement);
                    else pending.assign(input.data() + i, input.size() - i);
                    break;
                }
                const auto second = static_cast<unsigned char>(input[i + 1]);
                bool valid = second >= 0x80 && second <= 0xBF;
                if (start == 0xE0) valid = second >= 0xA0 && second <= 0xBF;
                if (start == 0xED) valid = second >= 0x80 && second <= 0x9F;
                if (start == 0xF0) valid = second >= 0x90 && second <= 0xBF;
                if (start == 0xF4) valid = second >= 0x80 && second <= 0x8F;
                for (std::size_t part = 2; part < width && valid; ++part) {
                    const auto next = static_cast<unsigned char>(input[i + part]);
                    valid = next >= 0x80 && next <= 0xBF;
                }
                if (!valid) { result.append(replacement); ++i; continue; }
                result.append(input, i, width);
                i += width;
            }
            return result;
        }
    }
    void TerminalProcess::publish_utf8_locked(std::string_view chunk, bool flush, bool is_stderr)
    {
        const auto bytes = decode_console_utf8(is_stderr ? stderr_utf8_pending_ : utf8_pending_, chunk, flush);
        if (bytes.empty()) return;
        append_output_locked(bytes, is_stderr);
        const auto start = cursor_;
        cursor_ += bytes.size();
        checked_port(event_port::Emit{"sessions_v2", event_port::Level::info, "terminal_output_delta", {},
            {{"terminalId", id_}, {"sequence", ++sequence_}, {"stream", is_stderr ? "stderr" : "stdout"},
                {"startCursor", start}, {"cursor", cursor_}, {"deltaBase64", terminal_base64(bytes)}}});
        // Command-scoped UI delivery happens where the log appends its bytes.
        // Completion is observed from the process handle, never PTY text.
    }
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
            self.publish_utf8_locked(chunk, false);
            return account_sandbox::Result<void>::success();
        } catch (...) {
            return account_sandbox::Result<void>::failure(
                convert_error<account_sandbox::Error>(exception_error("terminal_output", std::current_exception())));
        }
    }
    account_sandbox::Result<void> TerminalProcess::pipe_stderr(void* raw, std::string_view chunk)
    {
        try {
            auto& self = *static_cast<TerminalProcess*>(raw);
            std::lock_guard lock(self.mutex_);
            self.publish_utf8_locked(chunk, false, true);
            return account_sandbox::Result<void>::success();
        } catch (...) {
            return account_sandbox::Result<void>::failure(
                convert_error<account_sandbox::Error>(exception_error("terminal_stderr", std::current_exception())));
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
