#include <sandbox>

#include "error/error_schema.h"
#include "process/io_failure.h"

#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include "windows/access/acl_lock.h"
#include "configs/registry_config.h"
#else
#include <sys/stat.h>
#endif

#include <atomic>
#include <cerrno>
#include <cstdlib>
#include <iostream>
#include <memory>
#include <thread>

namespace
{
    [[noreturn]] void fail_error(sandbox::Error error)
    {
        std::cerr << nlohmann::json(error).dump(2) << '\n';
        std::exit(1);
    }

    void require(bool condition, const char* message)
    {
        if (!condition)
        {
            fail_error(sandbox::detail::make_error(
                "sandbox_error_schema_test",
                "assertion_error",
                message));
        }
    }

    sandbox::Error sample_error()
    {
        return {
            "plugin_loader", "invoke", "dependency_error", "Plugin invocation failed",
            {nullptr, false, 12, "detail", nlohmann::json::array({1, 2}),
             nlohmann::json{{"plugin_id", "test"}, {"path", "sample-path"}}},
            {
                {"sandbox", "grant_filesystem", "system_error", "Access denied",
                 {nlohmann::json{{"code", 5}, {"api", "SetNamedSecurityInfoW"},
                                 {"path", "sample-path"}}}, {}},
                {"provider", "request", "http_error", "HTTP request failed",
                 {nlohmann::json{{"status_code", 429}, {"body", "response"}}}, {}},
            },
        };
    }

    void schema_round_trip()
    {
        const auto original = sample_error();
        const auto encoded = sandbox::serialize_error(original);
        require(encoded.value.has_value() && !encoded.error, "serialize Result branch");
        require(encoded.value->size() == 6, "error field count");
        require(encoded.value->at("data").is_array(), "data must be an array");
        require(encoded.value->at("causes").is_array(), "causes must be an array");

        const auto decoded = sandbox::deserialize_error(*encoded.value);
        require(decoded.value.has_value() && !decoded.error, "deserialize Result branch");
        require(nlohmann::json(*decoded.value) == *encoded.value,
            "round trip lost error identity");

        auto invalid = *encoded.value;
        invalid["causes"][1]["data"] = nlohmann::json::object();
        const auto rejected = sandbox::deserialize_error(invalid);
        require(!rejected.value && rejected.error.has_value(), "invalid data accepted");
        require(rejected.error->type == "protocol_error", "schema error type");
        require(rejected.error->data.at(0).at("path") == "$.causes[1].data",
            "schema error path");
        require(rejected.error->data.at(0).at("payload") == invalid,
            "malformed payload lost");

        invalid = *encoded.value;
        invalid["code"] = 5;
        require(sandbox::deserialize_error(invalid).error.has_value(), "extra field accepted");
        invalid = *encoded.value;
        invalid.erase("operation");
        require(sandbox::deserialize_error(invalid).error.has_value(), "missing field accepted");
        invalid = *encoded.value;
        invalid["message"] = 5;
        require(sandbox::deserialize_error(invalid).error.has_value(), "non-string message accepted");
        invalid = *encoded.value;
        invalid["causes"] = nullptr;
        require(sandbox::deserialize_error(invalid).error.has_value(), "null causes accepted");
        require(sandbox::deserialize_error(nullptr).error.has_value(), "non-object error accepted");
    }

    void standard_error_details()
    {
        const auto native = sandbox::detail::make_native_error("NativeApi", 0xffff0001u);
        require(native.data.at(0).at("code") == 0xffff0001u, "DWORD was narrowed");
        require(native.data.at(0).at("api") == "NativeApi", "native API was lost");

        const auto system = sandbox::detail::make_system_error(
            "rename",
            std::error_code(EACCES, std::generic_category()),
            std::filesystem::path("old-path"));
        require(system.type == "system_error", "system error type changed");
        require(system.data.at(0).at("code") == EACCES, "native errno lost");
        require(system.data.at(0).at("category") == "generic", "native category lost");
        require(system.data.at(0).at("path") == "old-path", "native path lost");

        std::optional<sandbox::Error> merged = sample_error();
        sandbox::detail::merge_error(
            merged,
            sandbox::detail::make_error("cleanup", "operation_failed", "cleanup failed"),
            "outer",
            "primary and cleanup failed");
        require(merged.has_value() && merged->causes.size() == 2,
            "standard cause merge lost errors");
    }

    void result_and_config()
    {
        auto owned = sandbox::Result<std::unique_ptr<int>>::success(std::make_unique<int>(42));
        require(owned.value.has_value() && !owned.error && **owned.value == 42,
            "move-only Result");
        const auto failed = sandbox::Result<int>::failure(sample_error());
        require(!failed.value && failed.error.has_value(), "failure Result branch");
        const auto success = sandbox::Result<void>::success();
        require(success.value.has_value() && !success.error, "void Result branch");

        sandbox::config config;
        require(config.add("sample-path", sandbox::filesystem_access::read_only).value.has_value(), "valid config");
        const auto conflict = config.add("sample-path", sandbox::filesystem_access::read_write);
        require(conflict.error.has_value() && !conflict.value, "conflicting config accepted");
        require(config.error().has_value(), "config did not retain error");
        require(conflict.error->data.at(0).at("path") == "sample-path", "config path lost");

        sandbox::process_request request;
        request.config = sandbox::config{
            std::filesystem::path{},
            sandbox::filesystem_access::read_only};
        require(request.config.error().has_value(), "constructor error was not retained");
        const auto process = sandbox::process(request);
        require(process.error.has_value() && !process.value, "invalid config process accepted");
        require(!request.results.state.started, "invalid config started a process");
        require(nlohmann::json(*process.error) == nlohmann::json(*request.config.error()),
            "config error was not forwarded");

        sandbox::process_request invalid_network;
        invalid_network.network = static_cast<sandbox::network_access>(99);
        const auto invalid = sandbox::process(invalid_network);
        require(invalid.error.has_value(), "invalid process network policy accepted");
        require(invalid.error->data.at(0).at("requested_access") == 99,
            "process network policy lost");

        sandbox::process_request invalid_argv;
        invalid_argv.arguments = {std::string("bad\0argument", 12)};
        const auto invalid_argument = sandbox::process(invalid_argv);
        require(invalid_argument.error.has_value() && !invalid_argument.value,
            "process accepted a NUL-containing argument");
        require(invalid_argument.error->source == "sandbox"
            && invalid_argument.error->operation == "run_process"
            && invalid_argument.error->type == "invalid_argument",
            "process argv error lost its HHError identity");
    }

    void io_failure_details()
    {
        sandbox::detail::io_failure<int> no_progress;
        no_progress.record_no_progress(8, 32);
        const auto stalled = no_progress.observe("write(stdin)", std::generic_category());
        require(stalled.has_value() && stalled->type == "io_error", "zero-byte write error type");
        require(stalled->data.at(0).at("written") == 0, "observed write count lost");
        require(stalled->data.at(0).at("offset") == 8, "write offset lost");
        require(!stalled->data.at(0).contains("code"), "zero-byte write fabricated an OS code");
        require(stalled->data.at(0).at("api") == "write", "write API lost");

        sandbox::detail::io_failure<int> callback;
        callback.record_error(sandbox::detail::make_error(
            "output_callback",
            "resource_error",
            "output callback failed"));
        const auto error = callback.observe("read(stdout)", std::generic_category());
        require(error.has_value() && error->type == "resource_error", "callback error lost");

        callback.store(EACCES);
        const auto multiple = callback.observe("read(stdout)", std::generic_category());
        require(multiple.has_value() && multiple->causes.size() == 2,
            "independent I/O errors lost");
        require(multiple->causes.at(0).data.at(0).at("code") == EACCES, "I/O errno lost");
        require(multiple->causes.at(1).type == "resource_error", "callback error cause lost");
        require(sandbox::detail::io_already_observed(*stalled, stalled),
            "pre-termination error was duplicated");
        require(!sandbox::detail::io_already_observed(*error, stalled),
            "new I/O error was discarded");
    }

    void native_path_error_payload()
    {
        const auto missing = std::filesystem::temp_directory_path()
            / ("sandbox-missing-" + std::to_string(
                std::chrono::steady_clock::now().time_since_epoch().count()));
        const auto result = sandbox::registry(
            {missing, sandbox::filesystem_access::read_only},
            sandbox::registry_mode::reconcile);
        require(!result.registered.has_value() && result.path_errors.size() == 1,
            "missing path failure lost");
        const auto& error = result.path_errors.front().error;
        require(result.path_errors.front().path == missing, "failed path changed");
#ifdef _WIN32
        require(GetFileAttributesW(missing.c_str()) == INVALID_FILE_ATTRIBUTES,
            "missing fixture exists");
        const std::error_code original(
            static_cast<int>(GetLastError()),
            std::system_category());
        require(error.source == "sandbox" && error.operation == "GetFileAttributesW",
            "native error identity changed");
#else
        struct stat info{};
        require(::lstat(missing.c_str(), &info) != 0, "missing fixture exists");
        const std::error_code original(errno, std::generic_category());
        require(error.source == "sandbox" && error.operation == "lstat",
            "native error identity changed");
#endif
        require(error.data.front().at("code") == original.value(), "native path code changed");
        require(error.data.front().at("category") == original.category().name(),
            "native category changed");
        const auto encoded = sandbox::serialize_error(error);
        require(encoded.value.has_value() && encoded.value->size() == 6,
            "native path error serialization failed");
        const auto decoded = sandbox::deserialize_error(*encoded.value);
        require(decoded.value.has_value()
                && nlohmann::json(*decoded.value) == nlohmann::json(error),
            "native path error round trip changed payload");
    }

#if defined(_WIN32)
    void acl_lock_timeout_schema()
    {
        constexpr wchar_t mutex_name[] = L"Local\\Sandbox.FilesystemAcl";
        constexpr DWORD timeout_ms = sandbox::detail::configs::registry_lock_timeout_ms;

        HANDLE ready = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (ready == nullptr)
            fail_error(sandbox::detail::make_native_error("CreateEventW(ready)", GetLastError()));

        HANDLE release = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (release == nullptr)
        {
            const DWORD code = GetLastError();
            CloseHandle(ready);
            fail_error(sandbox::detail::make_native_error("CreateEventW(release)", code));
        }

        std::atomic<DWORD> owner_wait{WAIT_FAILED};
        std::atomic<DWORD> owner_error{ERROR_SUCCESS};
        std::thread owner([&]
        {
            HANDLE mutex = CreateMutexW(nullptr, FALSE, mutex_name);
            if (mutex == nullptr)
            {
                owner_error.store(GetLastError(), std::memory_order_release);
                SetEvent(ready);
                return;
            }

            const DWORD wait = WaitForSingleObject(mutex, timeout_ms);
            owner_wait.store(wait, std::memory_order_release);
            if (wait == WAIT_FAILED)
                owner_error.store(GetLastError(), std::memory_order_release);
            SetEvent(ready);

            if (wait == WAIT_OBJECT_0 || wait == WAIT_ABANDONED)
            {
                WaitForSingleObject(release, INFINITE);
                ReleaseMutex(mutex);
            }
            CloseHandle(mutex);
        });

        const DWORD ready_wait = WaitForSingleObject(ready, 6000);
        std::optional<sandbox::Error> timeout_error;
        if (ready_wait == WAIT_OBJECT_0
            && (owner_wait.load(std::memory_order_acquire) == WAIT_OBJECT_0
                || owner_wait.load(std::memory_order_acquire) == WAIT_ABANDONED))
        {
            sandbox::detail::filesystem::windows::acl_lock lock;
            auto acquired = lock.acquire();
            if (acquired.error)
                timeout_error = std::move(*acquired.error);
            if (auto cleanup = lock.close())
                fail_error(std::move(*cleanup));
        }

        SetEvent(release);
        owner.join();
        CloseHandle(release);
        CloseHandle(ready);

        require(ready_wait == WAIT_OBJECT_0, "registry lock owner did not become ready");
        require(owner_error.load(std::memory_order_acquire) == ERROR_SUCCESS,
            "registry lock owner failed");
        require(timeout_error.has_value(), "registry lock contention did not time out");
        require(timeout_error->source == "sandbox", "registry timeout source mismatch");
        require(timeout_error->operation == "acquire_acl_lock",
            "registry timeout operation mismatch");
        require(timeout_error->type == "timeout", "registry timeout type mismatch");
        require(timeout_error->message == "sandbox ACL lock acquisition timed out",
            "registry timeout message mismatch");
        require(timeout_error->data.size() == 1, "registry timeout data shape mismatch");
        require(timeout_error->data.at(0).at("api") == "WaitForSingleObject",
            "registry timeout API missing");
        require(timeout_error->data.at(0).at("mutex") == "Local\\Sandbox.FilesystemAcl",
            "registry timeout mutex missing");
        require(timeout_error->data.at(0).at("timeout_ms") == timeout_ms,
            "registry timeout duration missing");
        require(timeout_error->causes.empty(), "registry timeout has unexpected causes");
    }
#endif
}

int main()
{
    schema_round_trip();
    standard_error_details();
    result_and_config();
    io_failure_details();
    native_path_error_payload();
#if defined(_WIN32)
    acl_lock_timeout_schema();
#endif
    std::cout << "Sandbox error schema tests passed\n";
    return 0;
}
