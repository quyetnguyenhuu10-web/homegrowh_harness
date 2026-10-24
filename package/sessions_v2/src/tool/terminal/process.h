#pragma once
#include <account_sandbox>
#include <terminal>
#include <session_v2>
#include <tool/process_request.h>
#include "text_filter.h"
#include <condition_variable>
#include <deque>
#include <functional>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <thread>
namespace sessions_v2::detail
{
    class TerminalProcess final
    {
        // Native stream belongs to an individual command, not a PTY screen.
        using OutputSink = std::function<void(const std::string&, std::uint64_t, std::string_view, bool)>;
        struct Control { account_sandbox::terminal_control instruction; bool done = false; std::optional<Error> error; };
        account_sandbox::native_request request_;
        const std::string id_;
        OutputSink live_output_;
        mutable std::mutex mutex_;
        std::condition_variable_any wake_;
        std::deque<std::string> input_;
        std::deque<std::shared_ptr<Control>> controls_;
        std::shared_ptr<Control> controlling_;
        // A terminal owns a directory; each submitted command owns one readable log.
        std::filesystem::path log_directory_;
        std::fstream active_log_;
        // Only TerminalRun's first command log is normalized. Subsequent
        // TerminalWrite command logs keep their original PTY/pipe bytes.
        std::optional<TerminalLogTextFilter> run_log_filter_;
        std::filesystem::path active_log_path_;
        std::streampos reason_position_{};
        std::streampos status_position_{};
        const std::uint64_t command_number_;
        // UTF-8 decoding state belongs to this ConPTY byte stream, never to
        // an individual ReadFile/log consumer. At most one incomplete scalar.
        std::string utf8_pending_;
        std::string stderr_utf8_pending_;
        std::string output_tail_, stdout_tail_, stderr_tail_;
        bool output_truncated_ = false;
        std::uint64_t sequence_ = 0, cursor_ = 0;
        std::uint32_t pid_ = 0, runner_exit_ = 0;
        bool pty_ = true;
        bool started_ = false, closing_ = false, done_ = false, killed_ = false, interrupted_ = false;
        std::optional<Error> error_;
        std::jthread process_;
        std::optional<std::stop_callback<std::function<void()>>> close_callback_;
        static account_sandbox::Result<std::optional<std::string>> input(void*, std::stop_token);
        static account_sandbox::Result<void> output(void*, std::string_view);
        static account_sandbox::Result<void> pipe_stderr(void*, std::string_view);
        static account_sandbox::Result<void> started(void*, std::uint32_t);
        static account_sandbox::Result<std::optional<account_sandbox::terminal_control>> next_control(void*, std::stop_token);
        static account_sandbox::Result<void> controlled(void*, account_sandbox::Result<void>&&);
        void send_control(account_sandbox::terminal_control, std::uint32_t timeout_ms);
        void run(std::stop_token) noexcept;
        nlohmann::json locked_status() const;
        void finish_command_locked(std::string_view reason);
        void start_command_locked(const std::string& command);
        void append_output_locked(std::string_view chunk, bool is_stderr = false);
        void publish_utf8_locked(std::string_view chunk, bool flush, bool is_stderr = false);
    public:
        TerminalProcess(std::string&& id, account_sandbox::native_request&&, std::stop_token close_token,
            OutputSink live_output = {}, const std::filesystem::path& log_directory = {},
            std::uint64_t command_id = 1, std::string command = {});
        ~TerminalProcess();
        TerminalProcess(const TerminalProcess&) = delete;
        TerminalProcess& operator=(const TerminalProcess&) = delete;
        void await_start(std::uint32_t timeout_ms);
        // Wait for the native process-completion signal, bounded by the
        // caller's policy deadline. Never infer completion from elapsed time,
        // and never kill an unfinished command merely because the wait ended.
        nlohmann::json await_result(std::uint32_t yield_time_ms, std::stop_token request_stop = {});
        void write_raw(std::string bytes);
        void resize(account_sandbox::terminal_size size, std::uint32_t timeout_ms);
        void kill(std::uint32_t timeout_ms, bool interrupted = false);
        void cleanup_logs();
        void close_input();
        nlohmann::json status() const;
    };
}
