#include <session/session_internal.h>

#include <chrono>
#include <iostream>
#include <stdexcept>
#include <stop_token>

namespace
{
    using json = nlohmann::json;

    void require(bool condition, const char* message)
    {
        if (!condition) throw std::runtime_error(message);
    }

    void run(std::stop_token external)
    {
        sessions::detail::SessionData session(
            json::array(), json{{"messages", json::array()}}, json::array(),
            sessions::TransportProvider::openai,
            std::string("local"), std::string("test"), json::object(), json::object(),
            100, 90, 1000, UINT32_MAX,
            std::string{}, std::string{},
            std::filesystem::path("."), std::filesystem::path("tool_runtime"),
            std::filesystem::path("settings.toml"),
            sandbox::config{}, sandbox::config{}, sandbox::network_access::none,
            std::string("signature"), 0, 0, external);

        require(!session.close_token.stop_requested(), "Session started cancelled");
        sessions::detail::require_not_cancelled(session, "declare_request");

        const auto started = std::chrono::steady_clock::now();
        require(session.cancel_source.request_stop(), "First cancellation was not accepted");
        require(!session.cancel_source.request_stop(), "Duplicate cancellation was not idempotent");
        require(std::chrono::steady_clock::now() - started < std::chrono::seconds(2),
            "Cancellation waited for another worker");
        require(session.close_token.stop_requested(), "Worker/provider token did not observe cancellation");
        try
        {
            sessions::detail::require_not_cancelled(session, "start_request");
            throw std::runtime_error("Cancelled Session accepted new request");
        }
        catch (const sessions::ErrorException& error)
        {
            require(error.error().type == "cancelled"
                && error.error().operation == "start_request", "Cancellation was not structured");
        }
    }
}

int main()
{
    try
    {
        run({});
        std::stop_source external;
        // External close/cancel must reach the same internal token.
        std::stop_source external_before;
        external_before.request_stop();
        // The active-session path above checks the explicit cancel source.
        // A prior external signal must also propagate without waiting.
        sessions::detail::SessionData pre_cancelled(
            json::array(), json{{"messages", json::array()}}, json::array(),
            sessions::TransportProvider::openai,
            std::string("local"), std::string("test"), json::object(), json::object(),
            100, 90, 1000, UINT32_MAX,
            std::string{}, std::string{},
            std::filesystem::path("."), std::filesystem::path("tool_runtime"),
            std::filesystem::path("settings.toml"),
            sandbox::config{}, sandbox::config{}, sandbox::network_access::none,
            std::string("signature"), 0, 0, external_before.get_token());
        require(pre_cancelled.close_token.stop_requested(), "Pre-existing cancel was lost");
        std::cout << "Session cancellation and request guard PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
