#include "broker.h"
#include "daemon_scope.shared_leaf.h"
#include <native/tool/wide.shared_leaf.h>
#include <message_hub/message_hub.h>
#include <native/error.shared_leaf.h>
#include <native/error.shared_leaf.h>
#include <event_port>
#include <Windows.h>
#include <atomic>
#include <chrono>
#include <thread>
#include <limits>
#include <map>
#include <mutex>
#include <vector>
#include <bcrypt.h>
#include <array>
#include <cwchar>

namespace tool_dispatcher::native
{
std::uint32_t terminal_completion_wait_ms(bool pty, const nlohmann::json& plan)
{
    return pty ? plan.value("yield_time_ms", 0u) : pipe_completion_wait_ms;
}

namespace
{
// A per-conversation native capability, kept only in the owning
// Session runtime and the resident daemon's environment. It is never
// included in tool definitions, model arguments or command lines.
std::string grant_capability(const std::string& owner)
{
    static std::mutex lock;
    static std::map<std::string, std::string> capabilities;
    std::lock_guard guard(lock);
    if (const auto found = capabilities.find(owner); found != capabilities.end())
        return found->second;
    std::array<unsigned char, 32> random{};
    if (!BCRYPT_SUCCESS(BCryptGenRandom(nullptr, random.data(), static_cast<ULONG>(random.size()),
                                        BCRYPT_USE_SYSTEM_PREFERRED_RNG)))
        throw ErrorException(Error{"tool_dispatcher",
                                   "terminal_grant_capability",
                                   "system_error",
                                   "Failed to create native terminal grant capability",
                                   {},
                                   {}});
    constexpr char digits[] = "0123456789abcdef";
    std::string token;
    for (auto byte : random)
    {
        token.push_back(digits[byte >> 4]);
        token.push_back(digits[byte & 15]);
    }
    return capabilities.emplace(owner, std::move(token)).first->second;
}
std::vector<wchar_t> daemon_environment(const std::string& owner)
{
    const auto token = grant_capability(owner);
    const std::wstring secret = L"HH_NATIVE_TERMINAL_GRANT_CAP=" + std::wstring(token.begin(), token.end());
    const auto inherited = GetEnvironmentStringsW();
    if (!inherited)
        throw ErrorException(Error{"tool_dispatcher",
                                   "terminal_environment",
                                   "system_error",
                                   "Cannot read terminal daemon environment",
                                   {},
                                   {}});
    std::vector<wchar_t> environment;
    for (const wchar_t* item = inherited; *item; item += wcslen(item) + 1)
    {
        const auto count = wcslen(item);
        if (_wcsnicmp(item, L"HH_NATIVE_TERMINAL_GRANT_CAP=", 29) == 0)
            continue;
        environment.insert(environment.end(), item, item + count + 1);
    }
    FreeEnvironmentStringsW(inherited);
    environment.insert(environment.end(), secret.begin(), secret.end());
    environment.push_back(L'\0');
    environment.push_back(L'\0');
    return environment;
}
std::string utf8(const std::filesystem::path& path)
{
    const auto encoded = path.u8string();
    return {encoded.begin(), encoded.end()};
}
nlohmann::json hub_data(const message_hub::DataValue& input)
{
    return std::visit(
        [](const auto& value) -> nlohmann::json
        {
            using T = std::decay_t<decltype(value)>;
            if constexpr (std::is_same_v<T, message_hub::DataValue::Array>)
            {
                auto array = nlohmann::json::array();
                for (const auto& item : value)
                    array.push_back(hub_data(item));
                return array;
            }
            else if constexpr (std::is_same_v<T, message_hub::DataValue::Object>)
            {
                auto object = nlohmann::json::object();
                for (const auto& [key, item] : value)
                    object[key] = hub_data(item);
                return object;
            }
            else if constexpr (std::is_same_v<T, message_hub::Bytes>)
            {
                return nlohmann::json::binary(value);
            }
            else
                return value;
        },
        input.value);
}
Error hub_error(const message_hub::Error& error)
{
    auto data = nlohmann::json::array();
    for (const auto& item : error.data)
        data.push_back(hub_data(item));
    std::vector<Error> causes;
    for (const auto& cause : error.causes)
        causes.push_back(hub_error(cause));
    return {error.source, error.operation, error.type, error.message, std::move(data), std::move(causes)};
}
template <typename T> T require_hub(message_hub::Result<T> result)
{
    if (!result.ok())
        throw ErrorException(hub_error(*result.error));
    return std::move(*result.value);
}
Error parse_error(const nlohmann::json& value)
{
    Error error;
    error.source = value.at("source").get<std::string>();
    error.operation = value.at("operation").get<std::string>();
    error.type = value.at("type").get<std::string>();
    error.message = value.at("message").get<std::string>();
    error.data = value.at("data").get<nlohmann::json::array_t>();
    for (const auto& cause : value.at("causes"))
        error.causes.push_back(parse_error(cause));
    return error;
}
std::string endpoint(const std::string& owner)
{
    // Conversation IDs are generated by the trusted Host, never from
    // model tool arguments. Restrict names to a single pipe component.
    const bool valid_first = !owner.empty() &&
        ((owner.front() >= 'a' && owner.front() <= 'z') ||
         (owner.front() >= 'A' && owner.front() <= 'Z') ||
         (owner.front() >= '0' && owner.front() <= '9'));
    if (!valid_first || owner.size() > 160 ||
        owner.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-") !=
            std::string::npos)
        throw ErrorException(Error{"tool_dispatcher",
                                   "terminal_owner",
                                   "validation_error",
                                   "Terminal owner must be an ASCII identifier without path separators",
                                   {{{"terminal_owner_id", owner}}},
                                   {}});
    return "hh-terminal-v2-" + owner;
}
// Windows CreateProcessW argv escaping (including trailing backslashes).
// Configured arguments must never be concatenated as raw command text.
std::wstring quote_windows_arg(std::wstring_view value)
{
    std::wstring output = L"\"";
    std::size_t slashes = 0;
    for (const auto character : value)
    {
        if (character == L'\\')
        {
            ++slashes;
            continue;
        }
        if (character == L'"')
        {
            output.append(slashes * 2 + 1, L'\\');
            output.push_back(character);
        }
        else
        {
            output.append(slashes, L'\\');
            output.push_back(character);
        }
        slashes = 0;
    }
    output.append(slashes * 2, L'\\');
    return output + L'"';
}
bool inside_workspace(const std::filesystem::path& workspace, const std::filesystem::path& executable)
{
    auto work = workspace.begin();
    auto image = executable.begin();
    for (; work != workspace.end(); ++work, ++image)
    {
        if (image == executable.end() || _wcsicmp(work->c_str(), image->c_str()) != 0)
            return false;
    }
    return true;
}
void launch_daemon(const std::string& name, const RuntimeRequirements& runtime,
                   const std::filesystem::path& workspace, const std::string& delta_endpoint)
{
    const auto& executable = runtime.terminal_runtime.path;
    if (!std::filesystem::is_regular_file(executable))
        throw ErrorException(Error{"tool_dispatcher",
                                   "terminal_runtime_start",
                                   "configuration_error",
                                   "The independent terminal runtime executable is missing",
                                   {{{"path", utf8(executable)}}},
                                   {}});
    // The detached daemon runs outside PSEC. Never execute it from a
    // writable Session workspace, even when configured there.
    const auto canonical = std::filesystem::canonical(executable);
    if (inside_workspace(workspace, canonical))
        throw ErrorException(Error{"tool_dispatcher",
                                   "terminal_runtime_start",
                                   "permission_denied",
                                   "Terminal daemon cannot be launched from writable workspace",
                                   {{{"path", utf8(canonical)}, {"workspace", utf8(workspace)}}},
                                   {}});
    std::wstring command = quote_windows_arg(canonical.wstring());
    for (const auto& argument : runtime.terminal_runtime.arguments)
        command += L" " + quote_windows_arg(wide(argument));
    command += L" " + quote_windows_arg(std::wstring(name.begin(), name.end()));
    if (!delta_endpoint.empty())
        command += L" " + quote_windows_arg(wide(delta_endpoint));
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    PROCESS_INFORMATION process{};
    BOOL in_job = FALSE;
    if (!IsProcessInJob(GetCurrentProcess(), nullptr, &in_job))
        throw ErrorException(Error{"tool_dispatcher",
                                   "IsProcessInJob",
                                   "system_error",
                                   "Unable to verify terminal runtime process lifetime",
                                   {{{"code", GetLastError()}}},
                                   {}});
    // Host-owned terminals must share the Host's Job lifetime.
    // Standalone non-CLI clients retain the independent service policy.
    const bool cli_owned = GetEnvironmentVariableW(L"HH_CLI_JOB_BOUND", nullptr, 0) != 0;
    if (cli_owned && !in_job)
        throw ErrorException(Error{"tool_dispatcher",
                                   "terminal_runtime_start",
                                   "permission_denied",
                                   "Host-owned terminal runtime must inherit the Host Job Object",
                                   {},
                                   {}});
    // Under CLI-owned Job, terminal must remain a descendant so it
    // cannot outlive the user-facing CLI after an abnormal exit.
    // Outside that scope preserve the resident service's old policy.
    const DWORD flags =
        DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | (in_job && !cli_owned ? CREATE_BREAKAWAY_FROM_JOB : 0);
    auto environment = daemon_environment(name);
    if (!CreateProcessW(canonical.c_str(), command.data(), nullptr, nullptr, FALSE,
                        flags | CREATE_UNICODE_ENVIRONMENT, environment.data(),
                        canonical.parent_path().c_str(), &startup, &process))
        throw ErrorException(Error{"tool_dispatcher",
                                   "CreateProcessW(terminal_runtime)",
                                   "system_error",
                                   "Failed to launch independent terminal runtime",
                                   {{{"code", GetLastError()}, {"path", utf8(executable)}}},
                                   {}});
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
}
std::string pipe_path(const std::string& name) { return R"(\\.\pipe\)" + name; }
bool missing_endpoint(const message_hub::Error& error)
{
    for (const auto& field : error.data)
    {
        const auto* data = std::get_if<message_hub::DataValue::Object>(&field.value);
        if (!data)
            continue;
        const auto found = data->find("code");
        if (found != data->end())
        {
            const auto* code = std::get_if<std::int64_t>(&found->second.value);
            if (code && *code == ERROR_FILE_NOT_FOUND)
                return true;
        }
    }
    for (const auto& cause : error.causes)
        if (missing_endpoint(cause))
            return true;
    return false;
}
std::unique_ptr<message_hub::Client> connect_daemon(const std::string& name,
                                                    const RuntimeRequirements& runtime,
                                                    const std::filesystem::path& workspace,
                                                    TerminalHubConnector hub_connect, const std::string& delta_endpoint)
{
    // Cross-Session/process mutex prevents two Hosts from racing to
    // start the same owner's daemon. Never steal an existing pipe.
    const std::wstring mutex_name = L"Local\\hh-terminal-start-" + std::wstring(name.begin(), name.end());
    HANDLE mutex = CreateMutexW(nullptr, FALSE, mutex_name.c_str());
    if (!mutex)
        throw ErrorException(Error{"tool_dispatcher",
                                   "CreateMutexW",
                                   "system_error",
                                   "Cannot synchronize terminal runtime startup",
                                   {{{"code", GetLastError()}}},
                                   {}});
    struct ScopedMutex
    {
        HANDLE value;
        bool acquired = false;
        ~ScopedMutex()
        {
            if (acquired)
                ReleaseMutex(value);
            CloseHandle(value);
        }
    } guard{mutex};
    const auto waited = WaitForSingleObject(mutex, 15000);
    if (waited != WAIT_OBJECT_0 && waited != WAIT_ABANDONED)
        throw ErrorException(Error{"tool_dispatcher",
                                   "WaitForSingleObject(terminal_start)",
                                   "timeout",
                                   "Terminal startup mutex was not acquired",
                                   {{{"code", GetLastError()}}},
                                   {}});
    guard.acquired = true;
    auto connected = hub_connect(pipe_path(name));
    if (connected.ok())
        return std::move(*connected.value);
    // Only a missing endpoint is a reason to create a new daemon.
    if (!missing_endpoint(*connected.error))
        throw ErrorException(hub_error(*connected.error));
    launch_daemon(name, runtime, workspace, delta_endpoint);
    for (int attempt = 0; attempt < 100; ++attempt)
    {
        std::this_thread::sleep_for(std::chrono::milliseconds(50));
        connected = hub_connect(pipe_path(name));
        if (connected.ok())
            return std::move(*connected.value);
    }
    throw ErrorException(Error{"tool_dispatcher",
                               "terminal_runtime_connect",
                               "dependency_error",
                               "The terminal runtime did not accept Message Hub after starting",
                               {{{"endpoint", pipe_path(name)}}},
                               {hub_error(*connected.error)}});
}
std::string request_id()
{
    static std::atomic<std::uint64_t> next{0};
    return std::to_string(GetCurrentProcessId()) + "." + std::to_string(GetCurrentThreadId()) + "." +
           std::to_string(GetTickCount64()) + "." + std::to_string(++next);
}
} // namespace

TerminalBroker::TerminalBroker(EventPortCapabilities port, const std::filesystem::path& workspace, const RuntimeRequirements& runtime,
                               std::uint32_t timeout, std::string owner,
                               std::string conversation_id, std::string delta_endpoint, std::string delta_address,
                               TerminalHubConnector hub_connect,
                               TerminalModelFormatter format_model_result,
                               TerminalReplyDecoderFactory reply_decoder_factory,
                               TerminalLocalExecutor execute_local)
    : port_(port), workspace_(workspace), runtime_(runtime), timeout_ms_(timeout), owner_id_(std::move(owner)),
      conversation_id_(std::move(conversation_id)),
      delta_endpoint_(std::move(delta_endpoint)), delta_address_(std::move(delta_address)),
      hub_connect_(hub_connect), format_model_result_(format_model_result),
      reply_decoder_factory_(std::move(reply_decoder_factory)),
      execute_local_(std::move(execute_local))
{
    if (!hub_connect_ || !format_model_result_ || !reply_decoder_factory_ || !execute_local_)
        throw std::logic_error("Native terminal composition callbacks are required");
}
TerminalBroker::TerminalBroker(EventPortCapabilities port, const std::filesystem::path& workspace, const RuntimeRequirements& runtime,
                               std::uint32_t timeout, std::string owner, const std::filesystem::path&,
                               std::string conversation_id, std::string delta_endpoint, std::string delta_address,
                               TerminalHubConnector hub_connect, TerminalModelFormatter format_model_result,
                               TerminalReplyDecoderFactory reply_decoder_factory, TerminalLocalExecutor execute_local)
    : TerminalBroker(port, workspace, runtime, timeout, std::move(owner), std::move(conversation_id),
                     std::move(delta_endpoint), std::move(delta_address), hub_connect, format_model_result,
                     std::move(reply_decoder_factory), std::move(execute_local))
{
}

nlohmann::json TerminalBroker::execute_remote(const nlohmann::json& plan,
                                              account_sandbox::network_access network,
                                              bool trusted_unsandboxed)
{
    (void)endpoint(owner_id_);
    std::unique_ptr<message_hub::Client> connection;
    connection = connect_daemon(terminal_daemon_scope::endpoint(owner_id_, delta_endpoint_, delta_address_), runtime_, workspace_, hub_connect_, delta_endpoint_);
    const auto id = request_id();
    const auto reply_address = "terminal." + owner_id_ + ".reply." + id;
    const auto reply_handle = require_hub(connection->register_address(reply_address));
    nlohmann::json request{
        {"version", 1},
        {"owner_id", owner_id_},
        {"workspace", utf8(workspace_)},
        {"runtime_path", utf8(runtime_.runtime_path)},
        {"conversation_id", conversation_id_},
        {"terminal_delta_endpoint", delta_endpoint_},
        {"terminal_delta_address", delta_address_},
        {"timeout_ms", timeout_ms_},
        {"network", network == account_sandbox::network_access::internet_client ? "internet_client" : "none"},
        {"host_loopback", runtime_.host_loopback},
        {"plan", plan},
        {"reply_address", reply_address},
        {"request_id", id}};
    if (plan.value("operation", std::string{}) == "terminal_run")
    {
        // Only the Session-owned native grant API can populate this list.
        // Never accept a write grant from the model's TerminalRun plan.
        nlohmann::json grants = nlohmann::json::array();
        for (const auto& path : runtime_.write_paths)
            grants.push_back(utf8(path));
        request["session_write_grants"] = std::move(grants);
        if (!runtime_.write_paths.empty())
            request["session_grant_capability"] = grant_capability(terminal_daemon_scope::endpoint(owner_id_, delta_endpoint_, delta_address_));
        if (trusted_unsandboxed)
        {
            // A separate authenticated message field, never part of the
            // model/ToolWorker plan. The daemon validates this capability.
            request["terminal_unsandboxed"] = true;
            request["session_unsandboxed_capability"] = grant_capability(terminal_daemon_scope::endpoint(owner_id_, delta_endpoint_, delta_address_));
        }
    }
    require_hub(connection->send("terminal." + owner_id_ + ".commands", nlohmann::json::to_cbor(request),
                                 reply_address));
    nlohmann::json result;
    auto decode_reply = reply_decoder_factory_(id);
    if (!decode_reply)
        throw std::logic_error("Native terminal reply decoder is required");
    for (;;)
    {
        auto received = require_hub(connection->receive(reply_handle));
        if (received.kind == message_hub::MessageKind::receipt)
        {
            if (received.status == "failed" || received.status == "unconfirmed")
                throw ErrorException(
                    Error{"tool_dispatcher",
                          "terminal_runtime_delivery",
                          "dependency_error",
                          "Terminal command delivery was not confirmed",
                          {{{"message_id", received.message_id}, {"status", received.status}}},
                          {}});
            continue;
        }
        const auto complete = decode_reply(received.payload);
        if (!complete)
            continue;
        result = std::move(*complete);
        if (!result.is_object() || result.value("request_id", std::string{}) != id)
            throw ErrorException(Error{"tool_dispatcher",
                                       "terminal_runtime_read",
                                       "protocol_error",
                                       "Unexpected terminal command response correlation",
                                       {{{"request_id", id}}},
                                       {}});
        break;
    }
    if (!result.contains("ok") || !result.at("ok").is_boolean())
        throw ErrorException(Error{"tool_dispatcher",
                                   "terminal_runtime_read",
                                   "protocol_error",
                                   "Invalid terminal runtime response",
                                   {},
                                   {}});
    if (!result.at("ok").get<bool>())
        throw ErrorException(parse_error(result.at("error")));
    return result.at("value");
}

bool TerminalBroker::await_remote_completion(const std::string& terminal_id,
                                             std::chrono::steady_clock::time_point deadline,
                                             std::stop_token request_stop)
{
    if (request_stop.stop_requested())
        throw ErrorException(Error{"tool_dispatcher",
                                   "terminal_result_wait",
                                   "cancelled",
                                   "Session cancelled before native completion subscription",
                                   {},
                                   {}});
    (void)endpoint(owner_id_);
    auto connection = connect_daemon(terminal_daemon_scope::endpoint(owner_id_, delta_endpoint_, delta_address_), runtime_, workspace_, hub_connect_, delta_endpoint_);
    const auto id = request_id();
    const auto reply_address = "terminal." + owner_id_ + ".reply." + id;
    const auto signal_address = "terminal." + owner_id_ + ".c." + id;
    const auto reply = require_hub(connection->register_address(reply_address));
    const auto signal = require_hub(connection->register_address(signal_address));
    std::stop_callback stop(request_stop, [&] { connection->close(); });
    const auto deadline_ms =
        std::chrono::duration_cast<std::chrono::milliseconds>(deadline - std::chrono::steady_clock::now())
            .count();
    if (deadline_ms <= 0)
        return false;
    const nlohmann::json subscribe{{"version", 1},
                                   {"operation", "subscribe_completion"},
                                   {"owner_id", owner_id_},
                                   {"terminalId", terminal_id},
                                   {"stream_address", signal_address},
                                   {"deadline_ms", deadline_ms},
                                   {"reply_address", reply_address},
                                   {"request_id", id}};
    require_hub(connection->send("terminal." + owner_id_ + ".commands", nlohmann::json::to_cbor(subscribe),
                                 reply_address));
    const auto ack_wait =
        std::chrono::duration_cast<std::chrono::milliseconds>(deadline - std::chrono::steady_clock::now())
            .count();
    if (ack_wait <= 0)
        return false;
    auto initial_ack = connection->receive(reply, ack_wait);
    if (!initial_ack.ok())
    {
        if (request_stop.stop_requested())
            throw ErrorException(Error{"tool_dispatcher",
                                       "terminal_result_wait",
                                       "cancelled",
                                       "Session cancelled during terminal completion subscription",
                                       {},
                                       {}});
        if (initial_ack.error->type == "timeout")
            return false;
        throw ErrorException(hub_error(*initial_ack.error));
    }
    auto received = std::move(*initial_ack.value);
    while (received.kind != message_hub::MessageKind::data)
    {
        const auto remaining =
            std::chrono::duration_cast<std::chrono::milliseconds>(deadline - std::chrono::steady_clock::now())
                .count();
        if (remaining <= 0)
            return false;
        received = require_hub(connection->receive(reply, remaining));
    }
    const auto acknowledged = nlohmann::json::from_cbor(received.payload);
    if (acknowledged.value("request_id", std::string{}) != id || !acknowledged.value("ok", false))
        throw ErrorException(Error{"tool_dispatcher",
                                   "terminal_completion_subscribe",
                                   "protocol_error",
                                   "Native completion subscription was not acknowledged",
                                   {},
                                   {}});
    for (;;)
    {
        if (request_stop.stop_requested())
            throw ErrorException(Error{"tool_dispatcher",
                                       "terminal_result_wait",
                                       "cancelled",
                                       "Session cancelled during terminal completion wait",
                                       {},
                                       {}});
        const auto remaining =
            std::chrono::duration_cast<std::chrono::milliseconds>(deadline - std::chrono::steady_clock::now())
                .count();
        if (remaining <= 0)
            return false;
        auto frame = connection->receive(signal, remaining);
        if (!frame.ok())
        {
            if (request_stop.stop_requested())
                throw ErrorException(Error{"tool_dispatcher",
                                           "terminal_result_wait",
                                           "cancelled",
                                           "Session cancelled during terminal completion wait",
                                           {},
                                           {}});
            if (frame.error->type == "timeout")
                return false;
            throw ErrorException(hub_error(*frame.error));
        }
        if (frame.value->kind != message_hub::MessageKind::data)
            continue;
        const auto event = nlohmann::json::from_cbor(frame.value->payload);
        if (event.value("kind", std::string{}) != "completed" ||
            event.value("terminalId", std::string{}) != terminal_id)
            throw ErrorException(Error{"tool_dispatcher",
                                       "terminal_result_wait",
                                       "protocol_error",
                                       "Received an unrelated native terminal completion signal",
                                       {},
                                       {}});
        return true;
    }
}
void TerminalBroker::finish(nlohmann::json& packet, std::stop_token request_stop,
                            account_sandbox::network_access network, bool trusted_unsandboxed)
{
    const auto name = packet.at("tool_call").at("function").at("name").get<std::string>();
    if (name != "TerminalRun" && name != "TerminalInput" && name != "TerminalManager" &&
        name != "TerminalList" && name != "TerminalStatus" && name != "TerminalKill" &&
        name != "TerminalClose")
        return;
    auto& message = packet.at("result");
    auto body = nlohmann::json::parse(message.at("content").get<std::string>());
    auto& item = body.at("results").at(0);
    if (item.at("ok").get<bool>())
    {
        try
        {
            if (request_stop.stop_requested())
                throw ErrorException(Error{"tool_dispatcher",
                                           "terminal_control",
                                           "cancelled",
                                           "Session was cancelled before terminal command submission",
                                           {},
                                           {}});
            const auto& plan = item.at("value");
            if (name == "TerminalRun")
            {
                if (plan.contains("sandbox") && !plan.at("sandbox").is_boolean())
                    throw ErrorException(Error{"tool_dispatcher",
                                               "terminal_unsandboxed",
                                               "validation_error",
                                               "Terminal plan sandbox must be boolean",
                                               {},
                                               {}});
                const bool requested_unsandboxed = !plan.value("sandbox", true);
                if (requested_unsandboxed != trusted_unsandboxed)
                    throw ErrorException(Error{"tool_dispatcher",
                                               "terminal_unsandboxed",
                                               "permission_denied",
                                               "Terminal plan does not match trusted one-call approval",
                                               {},
                                               {}});
            }
            else if (trusted_unsandboxed)
            {
                throw ErrorException(Error{"tool_dispatcher",
                                           "terminal_unsandboxed",
                                           "permission_denied",
                                           "Unsandboxed approval is restricted to TerminalRun",
                                           {},
                                           {}});
            }
            // Command starts immediately; bounded wait is only for
            // delivery of its correlated tool result to the model.
            const auto batch_submitted_at = std::chrono::steady_clock::now();
            auto delay =
                name == "TerminalRun" ? terminal_completion_wait_ms(plan.value("pty", true), plan) : 0u;
            nlohmann::json response;
            if (owner_id_.empty())
            {
                response = execute_local_(plan, request_stop, network, runtime_.host_loopback,
                                          name == "TerminalRun" ? runtime_.write_paths
                                                                : std::vector<std::filesystem::path>{},
                                          trusted_unsandboxed);
            }
            else
            {
                auto immediate_plan = plan;
                // The remote call must only START the process. A pipe
                // terminal's fixed seven-minute wait belongs here in
                // the broker, where cancellation and completion events
                // remain correlated to the invoking model tool.
                if (name == "TerminalRun")
                    immediate_plan["yield_time_ms"] = 0;
                else
                    immediate_plan.erase("yield_time_ms");
                response = execute_remote(immediate_plan, network, trusted_unsandboxed);
            }
            // A reused terminal inherits its original PTY/pipe mode.
            // All commands in one batch share this exact deadline.
            if (name == "TerminalRun")
                delay = terminal_completion_wait_ms(response.value("pty", true), plan);
            const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(delay);
            if (name == "TerminalRun" && response.value("batch", false))
            {
                // Desktop must know which in-flight tool call owns each
                // native process before its completion-driven tool result
                // becomes available. A batch has independent terminal IDs.
                // PTYs retain their existing live-stream protocol. Only a
                // pipe TerminalRun needs an early command-to-tool mapping.
                const auto tool_call_id = packet.at("tool_call").value("id", std::string{});
                if (!response.value("pty", true) && !tool_call_id.empty())
                {
                    for (std::size_t index = 0; index < response.at("commands").size(); ++index)
                    {
                        const auto& command = response.at("commands").at(index);
                        if (!command.value("running", false) || !command.contains("terminalId"))
                            continue;
                        event_port::References references;
                        references.emplace_back(std::string("tool_call_id"), std::string(tool_call_id));
                        checked_port(port_, event_port::Emit{"tool_dispatcher",
                                                      event_port::Level::info,
                                                      "terminal_started",
                                                      std::move(references),
                                                      {{"tool_call_id", tool_call_id},
                                                       {"terminal_id", command.at("terminalId")},
                                                       {"pty", false},
                                                       {"command_index", index}}});
                    }
                }
                // One deadline for ALL N commands, including their launch
                // cost. Never wait N*yield_time_ms. Each command retains
                // its native ID, log and completion correlation.
                const auto batch_deadline = batch_submitted_at + std::chrono::milliseconds(delay);
                // Native process creation cannot be preempted by the
                // completion wait deadline. Surface its actual elapsed
                // time so tests/UI can distinguish launch cost from the
                // ONE shared completion wait, not a per-command wait.
                response["launchElapsedMs"] = std::chrono::duration_cast<std::chrono::milliseconds>(
                                                  std::chrono::steady_clock::now() - batch_submitted_at)
                                                  .count();
                std::size_t active = 0, errors = 0, completed = 0;
                for (auto& command : response.at("commands"))
                {
                    // A command that fails before TerminalProcess ownership is
                    // established retains its original launch error but has no
                    // native process to query. Do not replace that cause with
                    // an unrelated "Command is no longer owned" status error.
                    if (!command.contains("terminalId") ||
                        (command.value("status", std::string{}) == "failed" &&
                         !command.contains("pid")))
                    {
                        ++errors;
                        continue;
                    }
                    const auto terminal_id = command.at("terminalId").get<std::string>();
                    const auto milliseconds_left = [&]() -> std::uint32_t
                    {
                        const auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(
                                                   batch_deadline - std::chrono::steady_clock::now())
                                                   .count();
                        return remaining > 0 ? static_cast<std::uint32_t>(remaining) : 0u;
                    };
                    if (delay && command.value("running", false) && milliseconds_left())
                    {
                        if (!owner_id_.empty())
                            (void)await_remote_completion(terminal_id, batch_deadline, request_stop);
                        else
                        {
                            const auto wait = nlohmann::json{{"operation", "terminal_command_await"},
                                                             {"terminalId", terminal_id},
                                                             {"wait_ms", milliseconds_left()}};
                            (void)execute_local_(wait, request_stop, network, runtime_.host_loopback, {}, false);
                        }
                    }
                    // A status is always fetched by the *individual* native
                    // even after the shared deadline expires.
                    const auto status_plan =
                        nlohmann::json{{"operation", "terminal_command_status"}, {"terminalId", terminal_id}};
                    const auto fresh = owner_id_.empty() ? execute_local_(status_plan, request_stop,
                                                                          network, runtime_.host_loopback, {}, false)
                                                         : execute_remote(status_plan, network);
                    if (fresh.value("terminalId", std::string{}) != terminal_id)
                        throw ErrorException(Error{"tool_dispatcher",
                                                   "terminal_batch_status",
                                                   "protocol_error",
                                                   "Native terminal status ID mismatch",
                                                   {{{"terminalId", terminal_id}}},
                                                   {}});
                    for (const auto* field : {"running", "status", "commandStatus", "runnerExitCode",
                                              "exitCode", "error", "killed", "cursor", "output", "stdout",
                                              "stderr", "outputTruncated", "logPath", "pid", "userMessage",
                                              "startedAtMs", "finishedAtMs"})
                        if (fresh.contains(field))
                            command[field] = fresh.at(field);
                    if (command.value("running", false))
                        ++active;
                    else if (command.value("status", std::string{}) == "failed" ||
                             command.value("status", std::string{}) == "killed")
                        ++errors;
                    else
                        ++completed;
                }
                response["running"] = active > 0;
                response["runningCount"] = active;
                response["completedCount"] = completed;
                response["failed"] = errors;
                response["status"] = active ? "running" : errors ? "failed" : "completed";
            }
            format_model_result_(name, response);
            item = {{"ok", true}, {"value", std::move(response)}, {"error", nullptr}};
        }
        catch (...)
        {
            item = {{"ok", false},
                    {"value", nullptr},
                    {"error", exception_error("terminal_control", std::current_exception())}};
        }
    }
    message["content"] = body.dump();
}
} // namespace tool_dispatcher::native
