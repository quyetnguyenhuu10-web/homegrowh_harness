#include "computer_resident.h"
#include "packet_identity.shared_leaf.h"
#include <native/error.shared_leaf.h>
#include <message_hub/message_hub.h>

#include <Windows.h>
#include <bcrypt.h>
#include <algorithm>
#include <array>
#include <chrono>
#include <condition_variable>
#include <exception>
#include <mutex>
#include <string>
#include <thread>
#include <type_traits>
#include <utility>

namespace tool_dispatcher::native
{
namespace
{
nlohmann::json hub_data(const message_hub::DataValue& input)
{
    return std::visit(
        [](const auto& value) -> nlohmann::json
        {
            using T = std::decay_t<decltype(value)>;
            if constexpr (std::is_same_v<T, message_hub::DataValue::Array>)
            {
                auto items = nlohmann::json::array();
                for (const auto& item : value)
                    items.push_back(hub_data(item));
                return items;
            }
            else if constexpr (std::is_same_v<T, message_hub::DataValue::Object>)
            {
                auto fields = nlohmann::json::object();
                for (const auto& [key, item] : value)
                    fields[key] = hub_data(item);
                return fields;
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

// Per-call reply address and ACK identity: never reuse another call's
// response, even when independent clients use the same resident PID.
nlohmann::json hub_exchange(const std::string& endpoint, nlohmann::json command, std::uint32_t timeout_ms,
                            std::stop_token interrupted, ComputerHubConnector hub_connect)
{
    const std::string pipe = R"(\\.\pipe\)" + endpoint;
    auto client = require_hub(hub_connect(pipe));
    const auto identity = std::to_string(GetCurrentProcessId()) + "." + std::to_string(GetCurrentThreadId()) +
                          "." + std::to_string(command.at("command_id").get<std::uint64_t>());
    const auto reply_address = "computer." + endpoint + ".reply." + identity;
    const auto handle = require_hub(client->register_address(reply_address));
    command["reply_address"] = reply_address;
    const auto sent = require_hub(
        client->send("computer." + endpoint + ".commands", nlohmann::json::to_cbor(command), reply_address));
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeout_ms);
    while (!interrupted.stop_requested())
    {
        const auto now = std::chrono::steady_clock::now();
        if (now >= deadline)
            break;
        const auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count();
        const auto received = client->receive(handle, (std::min)(std::int64_t{100}, remaining));
        if (!received.ok())
        {
            if (received.error->type == "timeout")
                continue;
            throw ErrorException(hub_error(*received.error));
        }
        if (received.value->kind == message_hub::MessageKind::receipt)
        {
            if (received.value->message_id == sent &&
                (received.value->status == "failed" || received.value->status == "unconfirmed"))
                throw ErrorException(Error{"tool_dispatcher",
                                           "computer_use_delivery",
                                           "dependency_error",
                                           "Computer Use command was not delivered",
                                           {{{"message_id", sent}, {"status", received.value->status}}},
                                           {}});
            continue;
        }
        return nlohmann::json::from_cbor(received.value->payload);
    }
    throw ErrorException(
        Error{"tool_dispatcher",
              "computer_use_ipc",
              interrupted.stop_requested() ? "cancelled" : "timeout",
              interrupted.stop_requested() ? "Computer Use IPC cancelled" : "Computer Use IPC timed out",
              {{{"timeout_ms", timeout_ms}}},
              {}});
}

std::wstring quote_windows_arg(std::wstring_view text)
{
    std::wstring value(1, L'"');
    std::size_t slashes = 0;
    for (auto ch : text)
    {
        if (ch == L'\\')
        {
            ++slashes;
            continue;
        }
        value.append(slashes * (ch == L'"' ? 2 : 1), L'\\');
        slashes = 0;
        if (ch == L'"')
            value.push_back(L'\\');
        value.push_back(ch);
    }
    value.append(slashes * 2, L'\\');
    return value + L'"';
}

[[noreturn]] void windows_error(const char* operation, DWORD code)
{
    throw ErrorException(Error{"tool_dispatcher",
                               operation,
                               "system_error",
                               "Computer Use resident process failed",
                               {{{"code", code}, {"category", "win32"}}},
                               {}});
}

std::string make_endpoint()
{
    std::array<unsigned char, 16> data{};
    const auto status = BCryptGenRandom(nullptr, data.data(), static_cast<ULONG>(data.size()),
                                        BCRYPT_USE_SYSTEM_PREFERRED_RNG);
    if (status < 0)
        windows_error("BCryptGenRandom(computer_resident)", static_cast<DWORD>(status));
    constexpr char digits[] = "0123456789abcdef";
    std::string result = "hh-computer-use-v2-";
    for (const auto byte : data)
    {
        result.push_back(digits[byte >> 4]);
        result.push_back(digits[byte & 15]);
    }
    return result;
}

template <typename Callback>
nlohmann::json bounded_call(Callback callback, std::uint32_t timeout_ms, std::stop_token cancelled)
{
    struct State
    {
        std::mutex mutex;
        std::condition_variable ready;
        bool finished = false;
        nlohmann::json packet;
        std::exception_ptr error;
    } state;
    std::stop_source interrupt;
    std::thread thread(
        [&]
        {
            try
            {
                state.packet = callback(interrupt.get_token());
            }
            catch (...)
            {
                state.error = std::current_exception();
            }
            {
                std::lock_guard lock(state.mutex);
                state.finished = true;
            }
            state.ready.notify_all();
        });
    std::stop_callback notify(cancelled, [&] { state.ready.notify_all(); });
    std::unique_lock lock(state.mutex);
    const bool completed = state.ready.wait_for(lock, std::chrono::milliseconds(timeout_ms),
                                                [&] { return state.finished || cancelled.stop_requested(); });
    const bool interrupted = !completed || cancelled.stop_requested();
    lock.unlock();
    if (interrupted)
    {
        interrupt.request_stop();
        // Cancel *only this client worker's* synchronous pipe I/O.
        // ComputerResident's process and its listener remain alive.
        (void)CancelSynchronousIo(static_cast<HANDLE>(thread.native_handle()));
    }
    thread.join();
    if (interrupted)
        throw ErrorException(
            Error{"tool_dispatcher",
                  "computer_use_ipc",
                  cancelled.stop_requested() ? "cancelled" : "timeout",
                  cancelled.stop_requested() ? "Session cancelled" : "Computer Use IPC timed out",
                  {{{"timeout_ms", timeout_ms}}},
                  {}});
    if (state.error)
        std::rethrow_exception(state.error);
    return std::move(state.packet);
}
} // namespace

ComputerResident::ComputerResident(const std::filesystem::path& executable,
                                   const std::filesystem::path& workspace, ComputerHubConnector hub_connect)
    : endpoint_(make_endpoint()), hub_connect_(hub_connect)
{
    if (!hub_connect_)
        throw std::logic_error("Native Computer Use Message Hub connector is required");
    job_ = CreateJobObjectW(nullptr, nullptr);
    if (!job_)
        windows_error("CreateJobObjectW(computer_resident)", GetLastError());
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job_, JobObjectExtendedLimitInformation, &limits, sizeof(limits)))
    {
        const auto code = GetLastError();
        CloseHandle(job_);
        job_ = nullptr;
        windows_error("SetInformationJobObject(computer_resident)", code);
    }
    const auto exe = executable.wstring();
    std::wstring command = quote_windows_arg(exe) + L" -- computer_use_v2 --resident-channel " +
                           quote_windows_arg(std::wstring(endpoint_.begin(), endpoint_.end()));
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    PROCESS_INFORMATION info{};
    const auto directory = workspace.wstring();
    if (!CreateProcessW(exe.c_str(), command.data(), nullptr, nullptr, FALSE,
                        CREATE_SUSPENDED | CREATE_NO_WINDOW, nullptr,
                        directory.empty() ? nullptr : directory.c_str(), &startup, &info))
    {
        const auto code = GetLastError();
        CloseHandle(job_);
        job_ = nullptr;
        windows_error("CreateProcessW(computer_resident)", code);
    }
    process_ = info.hProcess;
    pid_ = info.dwProcessId;
    if (!AssignProcessToJobObject(job_, process_))
    {
        const auto code = GetLastError();
        (void)TerminateProcess(process_, ERROR_CANCELLED);
        CloseHandle(info.hThread);
        CloseHandle(process_);
        process_ = nullptr;
        CloseHandle(job_);
        job_ = nullptr;
        windows_error("AssignProcessToJobObject(computer_resident)", code);
    }
    if (ResumeThread(info.hThread) == static_cast<DWORD>(-1))
    {
        const auto code = GetLastError();
        CloseHandle(info.hThread);
        (void)TerminateJobObject(job_, ERROR_CANCELLED);
        CloseHandle(process_);
        process_ = nullptr;
        CloseHandle(job_);
        job_ = nullptr;
        windows_error("ResumeThread(computer_resident)", code);
    }
    CloseHandle(info.hThread);

    try
    {
        // A new listener may take several milliseconds to initialize.
        // This is startup discovery only, not automatic re-registration.
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(8);
        while (true)
        {
            if (WaitForSingleObject(process_, 0) != WAIT_TIMEOUT)
                windows_error("computer_resident_startup", ERROR_PROCESS_ABORTED);
            try
            {
                const auto response = hub_exchange(endpoint_, {{"type", "ping"}, {"command_id", 0}},
                                                   500, {}, hub_connect_);
                if (response.value("ready", false))
                    break;
                throw ErrorException(Error{"tool_dispatcher",
                                           "computer_resident_startup",
                                           "protocol_error",
                                           "Resident did not acknowledge startup",
                                           {},
                                           {}});
            }
            catch (const ErrorException&)
            { /* listener not yet ready */
            }
            catch (const std::system_error&)
            { /* listener not yet ready */
            }
            if (std::chrono::steady_clock::now() >= deadline)
                windows_error("computer_resident_startup", WAIT_TIMEOUT);
            Sleep(20);
        }
    }
    catch (...)
    {
        (void)TerminateJobObject(job_, ERROR_CANCELLED);
        CloseHandle(process_);
        process_ = nullptr;
        CloseHandle(job_);
        job_ = nullptr;
        throw;
    }
}

ComputerResident::~ComputerResident()
{
    // Session close/cancel is normally an orderly release, not an OS
    // crash. Ask the resident to close its overlay and destroy the
    // cursor-theme RAII scope BEFORE terminating the Job Object.
    // Otherwise TerminateJobObject would bypass every child destructor
    // and leave SetSystemCursor's user-wide effects behind.
    if (process_ && WaitForSingleObject(process_, 0) == WAIT_TIMEOUT)
    {
        try
        {
            const nlohmann::json cancel{
                {"id", "computer-resident-owner-close"},
                {"type", "function"},
                {"function", {{"name", "ComputerCancelSession"}, {"arguments", "{}"}}}};
            (void)execute(cancel, 3500, {});
        }
        catch (...)
        { /* Always tear down the Job on unresponsive IPC. */
        }
    }
    if (job_)
        (void)TerminateJobObject(job_, ERROR_CANCELLED);
    if (process_)
        CloseHandle(process_);
    if (job_)
        CloseHandle(job_);
}

nlohmann::json ComputerResident::execute(const nlohmann::json& call, std::uint32_t timeout_ms,
                                         std::stop_token cancelled)
{
    if (cancelled.stop_requested())
        throw ErrorException(
            Error{"tool_dispatcher", "computer_use_ipc", "cancelled", "Computer Use cancelled", {}, {}});
    if (WaitForSingleObject(process_, 0) != WAIT_TIMEOUT)
        throw ErrorException(Error{"tool_dispatcher",
                                   "computer_use_process",
                                   "process_error",
                                   "Computer Use process exited",
                                   {{{"pid", pid_}}},
                                   {}});
    const auto id = ++next_command_;
    const nlohmann::json command{{"command_id", id}, {"tool_call", call}};
    auto packet = bounded_call([this, &command, timeout_ms](std::stop_token interrupted)
                               { return hub_exchange(endpoint_, command, timeout_ms, interrupted, hub_connect_); },
                               timeout_ms, cancelled);
    validate_tool_worker_packet(packet, id, call);
    return packet;
}
} // namespace tool_dispatcher::native
