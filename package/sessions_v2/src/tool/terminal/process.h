#pragma once
#include <account_sandbox>
#include <terminal>
#include <session_v2>
#include <event_port_capabilities.contract.h>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <functional>
#include <filesystem>
#include <fstream>
#include <memory>
#include <mutex>
#include <optional>
#include <stop_token>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
namespace sessions_v2::detail
{
// TerminalProcess owns the incremental log projection for its first command.
// Live PTY bytes and subsequent command logs remain unchanged.
class TerminalLogTextFilter final
{
    enum class Escape
    {
        none,
        start,
        csi,
        osc,
        osc_esc,
        control_string,
        control_esc
    };
    Escape escape_ = Escape::none;
    std::string csi_;
    std::string line_;
    std::string last_line_;
    bool pending_cr_ = false;
    bool last_was_spinner_ = false;

    void finish_line(std::string& output);
    void append_character(char character, std::string& output);

  public:
    std::string feed(std::string_view bytes);
    std::string finish();
};

// Byte-exact wire encoder belongs to its sole native terminal stream owner.
std::string terminal_base64(std::string_view bytes);

class TerminalProcess final
{
    const EventPortCapabilities port_;
    // Public registry chooses the two distinct native security boundaries.
    // A leaf can execute only the immutable functions explicitly injected.
    using NativeRunner = account_sandbox::result (*)(const account_sandbox::native_request&);
    // Native stream belongs to an individual command, not a PTY screen.
    using CompletionTimes = std::optional<std::pair<std::int64_t, std::int64_t>>;
    using OutputSink = std::function<void(const std::string&, std::string_view, bool, CompletionTimes)>;
    struct Control
    {
        account_sandbox::terminal_control instruction;
        bool done = false;
        std::optional<Error> error;
    };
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
    // UTF-8 decoding state belongs to this ConPTY byte stream, never to
    // an individual ReadFile/log consumer. At most one incomplete scalar.
    std::string utf8_pending_;
    std::string stderr_utf8_pending_;
    std::string output_tail_, stdout_tail_, stderr_tail_;
    bool output_truncated_ = false;
    std::uint64_t sequence_ = 0, cursor_ = 0;
    std::uint32_t pid_ = 0, runner_exit_ = 0;
    bool pty_ = true;
    const bool unrestricted_ = false;
    const NativeRunner sandboxed_runner_;
    const NativeRunner unsandboxed_runner_;
    bool started_ = false, closing_ = false, done_ = false, killed_ = false, interrupted_ = false;
    // Native clock per terminal, never the shared TerminalRun batch clock.
    // Protected by mutex_ and returned with this terminal's status/result.
    std::optional<std::int64_t> started_at_ms_, finished_at_ms_;
    bool early_finish_requested_ = false, stopped_by_user_ = false;
    std::optional<std::string> user_message_;
    std::optional<Error> error_;
    std::jthread process_;
    std::optional<std::stop_callback<std::function<void()>>> close_callback_;
    static account_sandbox::Result<std::optional<std::string>> input(void*, std::stop_token);
    static account_sandbox::Result<void> output(void*, std::string_view);
    static account_sandbox::Result<void> pipe_stderr(void*, std::string_view);
    static account_sandbox::Result<void> started(void*, std::uint32_t);
    static account_sandbox::Result<std::optional<account_sandbox::terminal_control>>
    next_control(void*, std::stop_token);
    static account_sandbox::Result<void> controlled(void*, account_sandbox::Result<void>&&);
    void send_control(account_sandbox::terminal_control, std::uint32_t timeout_ms);
    void run(std::stop_token) noexcept;
    nlohmann::json locked_status() const;
    void finish_command_locked(std::string_view reason);
    void start_command_locked(const std::string& command);
    void append_output_locked(std::string_view chunk, bool is_stderr = false);
    void publish_utf8_locked(std::string_view chunk, bool flush, bool is_stderr = false);

  public:
    TerminalProcess(EventPortCapabilities port, std::string&& id, account_sandbox::native_request&&, std::stop_token close_token,
                    OutputSink live_output, const std::filesystem::path& log_directory,
                    std::string command, bool unrestricted,
                    NativeRunner sandboxed_runner, NativeRunner unsandboxed_runner);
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
    // Stop only an in-flight pipe command, retaining its log and all
    // output collected before native process completion. Repeated calls
    // for the same accepted finish are idempotent.
    nlohmann::json finish_early(std::optional<std::string> message, std::uint32_t timeout_ms);
    void cleanup_logs();
    void close_input();
    nlohmann::json status() const;
};
} // namespace sessions_v2::detail
