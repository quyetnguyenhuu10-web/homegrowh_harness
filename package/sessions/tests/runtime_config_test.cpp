#include <session>
#include <error/error.h>
#include "config_parser.h"
#include "command.h"
#include "runtime.h"
#include "wire_json.h"
#include <error/event_port.h>
#include <session/registration.h>
#include <algorithm>
#include <thread>
#include <vector>
#include <mutex>
#include <condition_variable>
#include <future>

#include <chrono>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>

namespace
{
    using nlohmann::json;
    void require(bool condition, const char* message)
    {
        if (!condition) throw std::runtime_error(message);
    }

    class RuntimeEvents final
    {
    public:
        RuntimeEvents() : registration_(sessions::detail::checked_port(
            event_port::Register{"session_runtime", {}})), reader_([this] { read(); }) {}

        ~RuntimeEvents()
        {
            auto closed = event_port::port(event_port::Close{registration_});
            if (closed.error) std::cerr << json(*closed.error).dump() << '\n';
            if (reader_.joinable()) reader_.join();
        }

        json wait_command(std::uint64_t id, bool expect_failure = false)
        {
            std::unique_lock lock(mutex_);
            const auto matches = [id](const auto& event)
            { return (event->type == "command_finished" || event->type == "command_failed")
                && event->data.at("command_id") == id; };
            require(changed_.wait_for(lock, std::chrono::seconds(10), [&]
            {
                return failure_ || std::any_of(events_.begin(), events_.end(), [&](const auto& event)
                { return matches(event); });
            }), "Runtime command did not finish");
            if (failure_) std::rethrow_exception(failure_);
            const auto& event = *std::find_if(events_.begin(), events_.end(), matches);
            require((event->type == "command_failed") == expect_failure, "unexpected command outcome");
            return event->data;
        }

        json wait_event(const char* type, std::optional<std::uint64_t> session_id = std::nullopt)
        {
            std::unique_lock lock(mutex_);
            const auto matches = [&](const auto& event)
            {
                return event->type == type && (!session_id || event->data.at("session_id") == *session_id);
            };
            require(changed_.wait_for(lock, std::chrono::seconds(10), [&]
            { return failure_ || std::any_of(events_.begin(), events_.end(), matches); }), "Runtime event did not arrive");
            if (failure_) std::rethrow_exception(failure_);
            return (*std::find_if(events_.begin(), events_.end(), matches))->data;
        }

        std::vector<std::uint64_t> ready_sessions()
        {
            std::lock_guard lock(mutex_);
            std::vector<std::uint64_t> result;
            for (const auto& event : events_)
                if (event->type == "session_ready") result.push_back(event->data.at("session_id"));
            return result;
        }

    private:
        void read() noexcept
        {
            try
            {
                for (;;)
                {
                    auto received = event_port::port(event_port::Read{registration_});
                    if (received.error)
                    {
                        if (received.error->type == "registration_closed") return;
                        throw sessions::ErrorException(sessions::detail::convert_error<sessions::Error>(
                            std::move(*received.error)));
                    }
                    {
                        std::lock_guard lock(mutex_);
                        events_.push_back(std::move(*received.value));
                    }
                    changed_.notify_all();
                }
            }
            catch (...)
            {
                { std::lock_guard lock(mutex_); failure_ = std::current_exception(); }
                changed_.notify_all();
            }
        }

        event_port::Registration registration_;
        std::mutex mutex_;
        std::condition_variable changed_;
        std::vector<event_port::EventPtr> events_;
        std::exception_ptr failure_;
        std::jthread reader_;
    };

    bool unsupported_path(const sessions::Error& error)
    {
        if (error.type == "unsupported_path") return true;
        return std::any_of(error.causes.begin(), error.causes.end(), unsupported_path);
    }

    json session_config(const std::filesystem::path& settings, const std::filesystem::path& workspace,
        const char* message)
    {
        return {{"credential_signature", "fixture"}, {"history", json::array({{{"role", "user"}, {"content", message}}})},
            {"session_current", {{"messages", json::array({{{"role", "user"}, {"content", message}}})}}},
            {"tool_definitions", json::array()},
            {"provider", "openai"}, {"endpoint", "unused"}, {"model_id", "fixture"},
            {"context_limit", 10000}, {"compact_threshold", 9000}, {"tool_result_timeout_ms", -1},
            {"session_timeout_ms", -1}, {"compaction_prompt", ""}, {"workspace_path", workspace.string()},
            {"settings_path", settings.string()}, {"sandbox_config", {{"read_only", json::array()},
                {"read_write", json::array({workspace.string()})}, {"network", "none"}}}};
    }

    void write(const std::filesystem::path& path, const std::string& text)
    {
        std::ofstream file(path, std::ios::binary);
        file << text;
        if (!file) throw std::system_error(errno, std::generic_category(), path.string());
    }

    json workspace_config(const std::filesystem::path& path, const char* access,
        const char* mode = "reconcile", const char* network = "none")
    {
        return {{"path", path.string()}, {"filesystem_access", access},
            {"network_access", network}, {"registry_mode", mode}};
    }

    void independent_failures(const std::filesystem::path& root, const std::filesystem::path& settings)
    {
        auto read_only = session_config(settings, root / "first", "read only");
        read_only["sandbox_config"]["read_write"] = json::array();
        read_only["sandbox_config"]["read_only"] = json::array({(root / "first").string()});
        auto pending = session_config(settings, root / "second", "pending");
        pending["sandbox_config"]["read_write"] = json::array({(root / "unlisted").string()});
        auto network_failed = session_config(settings, root / "first", "network failed");
        network_failed["sandbox_config"]["read_write"] = json::array();
        network_failed["sandbox_config"]["network"] = "internet_client";
        auto source = json{{"sessions", json::array({session_config(settings, root / "first", "failed RW"),
            read_only, session_config(settings, root / "second", "independent"), pending, network_failed})},
            {"workspaces", json::array({workspace_config(root / "first", "read_write", "reconcile", "internet_client"),
                workspace_config(root / "second", "read_write"), workspace_config(root / "first", "read_only"),
                workspace_config(root / "nonexistent", "read_only")})}};
        const auto hard_link = root / "first/hard-link.txt";
        write(root / "original.txt", "hard-link fixture");
        std::error_code code;
        std::filesystem::create_hard_link(root / "original.txt", hard_link, code);
        if (code) throw std::filesystem::filesystem_error("create_hard_link", hard_link, code);
        json expected_error;
        RuntimeEvents events;
        auto registrar = [&](const sessions::WorkspaceConfig& workspace)
        {
            if (workspace.path == root / "first" && workspace.filesystem_access == sandbox::permission::read_only)
            {
                const bool removed = std::filesystem::remove(hard_link, code);
                if (code) throw std::filesystem::filesystem_error("remove", hard_link, code);
                require(removed, "hard-link fixture was not removed");
            }
            auto result = sandbox::registry({workspace.path, workspace.filesystem_access}, workspace.registry_mode);
            if (workspace.path == root / "first" && workspace.filesystem_access == sandbox::permission::read_write)
            {
                try { sessions::detail::require_registration(result); }
                catch (...) { expected_error = sessions_runtime::error_json(std::current_exception(), "register_session"); }
            }
            return result;
        };
        sessions_runtime::Runtime runtime(sessions_runtime::Runtime::WorkspaceRegistrar(std::move(registrar)));
        require(!runtime.execute({1, sessions_runtime::CommandOpcode::register_session, std::move(source)}), "runtime closed");
        (void)events.wait_command(1);
        const auto failed = events.wait_event("session_registration_failed", 0);
        const auto network_failed_event = events.wait_event("session_registration_failed", 4);
        (void)events.wait_event("session_ready", 2);
        (void)events.wait_event("session_ready", 1);
        const auto workspace_failure = events.wait_event("workspace_registration_failed");
        require(workspace_failure.at("path") == (root / "nonexistent").string(), "unmatched workspace failure was lost");
        require(events.ready_sessions() == std::vector<std::uint64_t>({2, 1}), "failure affected a different capability or published an unbound Session");
        require(!runtime.execute({2, sessions_runtime::CommandOpcode::declare_request, {{"session_id", 0}}}), "runtime closed");
        const auto command_failure = events.wait_command(2, true);
        require(!runtime.execute({3, sessions_runtime::CommandOpcode::declare_request, {{"session_id", 1}}}), "RO Session could not run");
        (void)events.wait_command(3);
        require(!runtime.execute({4, sessions_runtime::CommandOpcode::declare_request, {{"session_id", 2}}}), "independent Session could not run");
        (void)events.wait_command(4);
        require(!runtime.execute({5, sessions_runtime::CommandOpcode::declare_request, {{"session_id", 4}}}), "runtime closed");
        const auto network_command_failure = events.wait_command(5, true);
        std::promise<void> entered;
        auto started = entered.get_future();
        std::jthread waiting([&]
        {
            entered.set_value();
            (void)runtime.execute({6, sessions_runtime::CommandOpcode::declare_request, {{"session_id", 3}}});
        });
        started.wait();
        runtime.request_close();
        waiting.join();
        require(events.wait_command(6, true).at("error").at("type") == "cancelled", "pending Session was not cancelled");
        require(runtime.execute({7, sessions_runtime::CommandOpcode::close, nullptr}), "runtime did not close");
        require(events.wait_command(7).at("result").at("sessions").size() == 2, "unready Sessions were created");
        require(!expected_error.is_null() && failed.at("error") == expected_error
            && network_failed_event.at("error") == expected_error
            && command_failure.at("error") == expected_error
            && network_command_failure.at("error") == expected_error,
            "native registration error changed across filesystem/network Session boundaries");
    }

    void run(const std::filesystem::path& root)
    {
        std::filesystem::create_directories(root / "runtime/tools");
        std::filesystem::create_directories(root / "configs");
        std::filesystem::create_directories(root / "first");
        std::filesystem::create_directories(root / "second");
        for (const auto* name : {"tool_runtime.exe", "node.exe", "edit_file.exe", "tools/tool_host.js"})
            write(root / "runtime" / name, "fixture");
        const auto settings = root / "configs/settings.toml";
        write(settings, "[runtime]\nregistry_mode = 'reconcile'\n"
            "executable_directory = {path='../runtime',access='read_only'}\n"
            "config_directory = {path='.',access='read_only'}\n"
            "tool_runtime_executable = {path='../runtime/tool_runtime.exe'}\n"
            "node_executable = {path='../runtime/node.exe'}\n"
            "edit_file_executable = {path='../runtime/edit_file.exe'}\n"
            "tool_host = {path='../runtime/tools/tool_host.js'}\n"
            "tool_runtime_tools = {path='../runtime/tools'}\n");
        auto read_only = session_config(settings, root / "first", "two");
        read_only["sandbox_config"]["read_write"] = json::array();
        read_only["sandbox_config"]["read_only"] = json::array({(root / "first").string()});
        auto multi_root = session_config(settings, root / "first", "four");
        multi_root["sandbox_config"]["read_only"] = json::array({(root / "second").string()});
        auto network_only = session_config(settings, root / "first", "five");
        network_only["sandbox_config"]["read_write"] = json::array();
        network_only["sandbox_config"]["network"] = "internet_client";
        auto input = json{{"sessions", json::array({session_config(settings, root / "first", "one"), read_only,
            session_config(settings, root / "second", "three"), multi_root, network_only})},
            {"workspaces", json::array({workspace_config(root / "first", "read_write", "refresh"),
                workspace_config(root / "second", "read_only"), workspace_config(root / "first", "read_only"),
                workspace_config(root / "second", "read_write"),
                workspace_config(root / "first", "read_write", "reconcile", "internet_client")})}};
        const auto source = input;
        auto config = sessions_runtime::parse_runtime_config(std::move(input));
        require(config.sessions.size() == 5 && config.workspaces.size() == 5, "batch shape was lost");
        require(config.workspaces[0].registry_mode == sandbox::registry_mode::refresh
            && config.workspaces[1].filesystem_access == sandbox::permission::read_only
            && config.workspaces[1].network_access == sandbox::network_access::none
            && config.workspaces[4].network_access == sandbox::network_access::internet_client,
            "workspace policy changed");

        const auto hard_link = root / "runtime/hard-link.js";
        std::error_code code;
        std::filesystem::create_hard_link(root / "runtime/tools/tool_host.js", hard_link, code);
        if (code) throw std::filesystem::filesystem_error("create_hard_link", hard_link, code);
        auto direct_config = sessions_runtime::parse_session_config(json(source["sessions"][0]));
        auto direct_session = sessions::register_session(std::move(direct_config));
        (void)sessions::close_session(std::move(direct_session));
        auto bootstrap = sessions_runtime::parse_session_config(json(source["sessions"][0]));
        bool registration_failed = false;
        try { sessions::register_runtime_permissions(bootstrap); }
        catch (const sessions::ErrorException& error) { registration_failed = unsupported_path(error.error()); }
        require(registration_failed, "explicit runtime registry accepted a hard link");
        const bool removed = std::filesystem::remove(hard_link, code);
        if (code) throw std::filesystem::filesystem_error("remove", hard_link, code);
        require(removed, "hard-link fixture was not removed");
        std::mutex mutex;
        std::condition_variable changed;
        bool second_entered = false;
        bool release_second = false;
        {
        RuntimeEvents events;
        auto registrar = [&](const sessions::WorkspaceConfig& workspace)
        {
            if (workspace.path == root / "second" && workspace.filesystem_access == sandbox::permission::read_only)
            {
                std::unique_lock lock(mutex);
                second_entered = true;
                changed.notify_all();
                if (!changed.wait_for(lock, std::chrono::seconds(5), [&] { return release_second; }))
                    throw std::runtime_error("first Session waited for the entire registration batch");
            }
            return sandbox::registry({workspace.path, workspace.filesystem_access}, workspace.registry_mode);
        };
        sessions_runtime::Runtime runtime(sessions_runtime::Runtime::WorkspaceRegistrar(std::move(registrar)));
        require(!runtime.execute({1, sessions_runtime::CommandOpcode::register_session, source}),
            "registration unexpectedly closed runtime");
        require(events.wait_command(1).at("state") == "registering", "registration was not asynchronous");
        {
            std::unique_lock lock(mutex);
            require(changed.wait_for(lock, std::chrono::seconds(5), [&] { return second_entered; }),
                "registrar never reached the second workspace");
        }
        (void)events.wait_event("session_ready", 0);
        require(events.ready_sessions() == std::vector<std::uint64_t>({0}),
            "network permission did not participate in Session readiness");
        require(!runtime.execute({2, sessions_runtime::CommandOpcode::declare_request, {{"session_id", 0}}}),
            "first Session could not run during registration");
        require(events.wait_command(2).at("session_id") == 0, "first Session selector was lost");
        {
            std::lock_guard lock(mutex);
            release_second = true;
        }
        changed.notify_all();
        std::uint64_t command_id = 3;
        for (const std::uint64_t session_id : {3, 1, 2, 4})
        {
            require(!runtime.execute({command_id, sessions_runtime::CommandOpcode::declare_request, {{"session_id", session_id}}}),
                "ready Session could not run");
            require(events.wait_command(command_id++).at("session_id") == session_id, "Session selector was lost");
        }
        require(events.ready_sessions() == std::vector<std::uint64_t>({0, 3, 1, 2, 4}),
            "Sessions did not publish in filesystem/network dependency completion order");
        require(runtime.execute({command_id, sessions_runtime::CommandOpcode::close, nullptr}), "runtime did not close batch");
        const auto result = events.wait_command(command_id);
        const auto& results = result.at("result").at("sessions");
        require(results.size() == 5 && results[0]["history"][0]["content"] == "one"
            && results[1]["history"][0]["content"] == "two" && results[2]["history"][0]["content"] == "three"
            && results[3]["history"][0]["content"] == "four" && results[4]["history"][0]["content"] == "five", "batch mixed Session histories");
        }
        independent_failures(root, settings);

        for (const auto& mode : {json(true), json("reuse"), json(1)})
        {
            auto invalid = source;
            invalid["workspaces"][0]["registry_mode"] = mode;
            bool rejected = false;
            try { (void)sessions_runtime::parse_runtime_config(std::move(invalid)); }
            catch (const std::invalid_argument&) { rejected = true; }
            require(rejected, "invalid workspace registration mode was accepted");
        }
        for (const auto opcode : {2, 9, 10, 11, 12})
        {
            json payload = {{"session_id", 1}};
            if (opcode == 11 || opcode == 12) payload["turn_id"] = 1;
            if (opcode == 11) payload["tool_index"] = 0;
            const auto decoded = sessions_runtime::decode_command(json::to_cbor(json::array({1, opcode, payload})));
            require(decoded.payload.at("session_id") == 1, "session selector was lost in CBOR");
            payload["session_id"] = -1;
            bool rejected = false;
            try { (void)sessions_runtime::decode_command(json::to_cbor(json::array({1, opcode, payload}))); }
            catch (const std::invalid_argument&) { rejected = true; }
            require(rejected, "negative session selector was accepted");
        }
    }
}

int main()
{
    const auto root = std::filesystem::current_path() /
        ("runtime-config-test-" + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    std::optional<sessions::Error> failure;
    try { run(root); }
    catch (...) { failure = sessions::detail::exception_error("runtime_config_test", std::current_exception()); }
    std::error_code code;
    std::filesystem::remove_all(root, code);
    if (code)
    {
        auto cleanup = sessions::detail::exception_error("runtime_config_cleanup",
            std::filesystem::filesystem_error("remove_all", root, code));
        if (failure) failure->causes.push_back(std::move(cleanup));
        else failure = std::move(cleanup);
    }
    if (failure) { std::cerr << json(*failure).dump() << '\n'; return 1; }
    std::cout << "runtime batch config tests passed\n";
}
