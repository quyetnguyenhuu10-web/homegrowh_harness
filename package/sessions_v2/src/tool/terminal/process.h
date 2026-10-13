#pragma once
#include <account_sandbox>
#include <terminal>
#include <session_v2>
#include <tool/process_request.h>
#include <condition_variable>
#include <deque>
#include <functional>
#include <mutex>
#include <thread>
namespace sessions_v2::detail
{
    class TerminalProcess final
    {
        using OutputSink = std::function<void(const std::string&, std::string_view)>;
        struct Control { account_sandbox::terminal_control instruction; bool done = false; std::optional<Error> error; };
        account_sandbox::native_request request_;
        const std::string id_;
        OutputSink live_output_;
        mutable std::mutex mutex_;
        std::condition_variable wake_;
        std::deque<std::string> input_;
        std::deque<std::shared_ptr<Control>> controls_;
        std::shared_ptr<Control> controlling_;
        terminal::output_store output_;
        std::uint64_t sequence_ = 0, cursor_ = 0;
        std::uint32_t pid_ = 0, runner_exit_ = 0;
        bool started_ = false, closing_ = false, done_ = false, killed_ = false;
        std::optional<Error> error_;
        std::jthread process_;
        std::optional<std::stop_callback<std::function<void()>>> close_callback_;
        static account_sandbox::Result<std::optional<std::string>> input(void*, std::stop_token);
        static account_sandbox::Result<void> output(void*, std::string_view);
        static account_sandbox::Result<void> started(void*, std::uint32_t);
        static account_sandbox::Result<std::optional<account_sandbox::terminal_control>> next_control(void*, std::stop_token);
        static account_sandbox::Result<void> controlled(void*, account_sandbox::Result<void>&&);
        void send_control(account_sandbox::terminal_control, std::uint32_t timeout_ms);
        void run(std::stop_token) noexcept;
        nlohmann::json locked_status() const;
    public:
        TerminalProcess(std::string&& id, account_sandbox::native_request&&, std::stop_token close_token,
            OutputSink live_output = {});
        ~TerminalProcess();
        TerminalProcess(const TerminalProcess&) = delete;
        TerminalProcess& operator=(const TerminalProcess&) = delete;
        void await_start(std::uint32_t timeout_ms);
        void write(std::string&& command, bool stop_before);
        void write_raw(std::string bytes);
        void resize(account_sandbox::terminal_size size, std::uint32_t timeout_ms);
        void kill(std::uint32_t timeout_ms);
        void close_input();
        nlohmann::json status() const;
        nlohmann::json read(std::uint64_t cursor, std::size_t limit) const;
    };
}
