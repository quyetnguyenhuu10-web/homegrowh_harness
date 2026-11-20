#include <model_protocol>

#include <iostream>
#include <atomic>
#include <chrono>
#include <stdexcept>
#include <thread>

namespace
{
using model_protocol::Error;
using model_protocol::Result;
using model_protocol::endpoint_client::EventSink;
using Json = nlohmann::json;

struct Observed
{
    Json echoed;
    Json headers;
    std::size_t events = 0;
    std::size_t finished = 0;
    std::string raw;
};

void require(bool condition, const char* description)
{
    if (!condition)
        throw std::runtime_error(description);
}

bool has_data(const Error& error, std::string_view key, const Json& value)
{
    for (const auto& item : error.data)
    {
        if (item.is_object() && item.contains(std::string(key)) && item.at(std::string(key)) == value)
            return true;
    }
    return false;
}

Result<void> receive(void* context, std::string&& raw)
{
    auto& observed = *static_cast<Observed*>(context);
    observed.events++;
    observed.raw = raw;
    if (raw != "[DONE]")
    {
        const Json payload = Json::parse(raw);
        if (payload.contains("echo"))
            observed.echoed = payload.at("echo");
        if (payload.contains("headers"))
            observed.headers = payload.at("headers");
    }
    return Result<void>::success();
}

Result<void> finished(void* context)
{
    ++static_cast<Observed*>(context)->finished;
    return Result<void>::success();
}

Result<void> fail_callback(void*, std::string&&)
{
    return Result<void>::failure(
        Error{"user_callback", "receive", "intentional_error", "stop processing", {Json{{"code", 42}}}, {}});
}
} // namespace

int main(int argc, char** argv)
{
    if (argc != 2)
        return 2;
    try
    {
        const std::string base = argv[1];
        const Json body = {
            {"model", 42}, {"custom", Json::array({true, "test"})}, {"other", {{"nested", "kept"}}}};

        const auto invalid = model_protocol::endpoint_client::request("", "", body);
        require(!invalid && invalid.error->source == "model_protocol" &&
                    invalid.error->type == "invalid_argument",
                "Empty URL must return structured failure");

        Observed observed;
        const auto success = model_protocol::endpoint_client::request(
            base + "/echo", "Bearer test", body, EventSink{&observed, &receive, &finished});
        require(success && observed.echoed == body && observed.events == 2 && observed.finished == 1,
                "Successful request must forward original body and raw SSE payloads");

        Observed correlated;
        const auto with_headers = model_protocol::endpoint_client::request(
            base + "/echo", "Bearer test", body, EventSink{&correlated, &receive, &finished},
            {{"X-HH-Loop-Id", "loop_transport_fixture"}, {"X-Correlation-Test", "unchanged"}});
        require(with_headers && correlated.echoed == body &&
                    correlated.headers.at("x-hh-loop-id") == "loop_transport_fixture" &&
                    correlated.headers.at("authorization") == "Bearer test" &&
                    correlated.headers.at("x-correlation-test") == "unchanged",
                "Transport must forward caller headers unchanged without mutating body/auth");
        using model_protocol::endpoint_client::RequestHeaders;
        const std::vector<RequestHeaders> invalid_headers = {{{"X-Test", "ok\r\nInjected: bad"}},
                                                             {{"Invalid:Name", "x"}},
                                                             {{"authorization", "stolen"}},
                                                             {{"hOsT", "evil"}},
                                                             {{"Content-Length", "0"}},
                                                             {{"X-Test", "a"}, {"x-test", "b"}},
                                                             {{"", "x"}},
                                                             {{"X-Nul", std::string("a\0b", 3)}}};
        for (const auto& headers : invalid_headers)
        {
            const auto rejected = model_protocol::endpoint_client::request("http://127.0.0.1:1/unreachable",
                                                                           "", body, {}, headers);
            require(!rejected && rejected.error->source == "model_protocol" &&
                        rejected.error->type == "invalid_argument",
                    "Invalid header must fail before network I/O");
        }

        const auto failed = model_protocol::endpoint_client::request(base + "/http", "", body);
        require(!failed && failed.error->type == "http_error" && has_data(*failed.error, "status_code", 429),
                "HTTP error must retain original status");

        const auto callback = model_protocol::endpoint_client::request(base + "/echo", "", body,
                                                                       EventSink{nullptr, &fail_callback});
        require(!callback && callback.error->source == "user_callback" &&
                    callback.error->operation == "receive",
                "Callback failures must be forwarded unchanged");

        Observed raw;
        const auto raw_response = model_protocol::endpoint_client::request(
            base + "/raw", "", body,
            EventSink{&raw, [](void* context, std::string&& event) -> Result<void>
                      {
                          static_cast<Observed*>(context)->raw = std::move(event);
                          return Result<void>::success();
                      }});
        require(raw_response && raw.raw == "not-json",
                "Endpoint client must not parse provider protocol payloads");

        std::stop_source cancel;
        std::atomic<bool> idle{false};
        std::chrono::steady_clock::time_point cancelled_at;
        std::jthread canceller(
            [&]
            {
                idle.wait(false);
                std::this_thread::sleep_for(std::chrono::milliseconds(50));
                cancelled_at = std::chrono::steady_clock::now();
                cancel.request_stop();
            });
        const auto cancelled = model_protocol::endpoint_client::request(
            base + "/idle", "", body,
            EventSink{&idle,
                      [](void* context, std::string&&) -> Result<void>
                      {
                          auto& idle = *static_cast<std::atomic<bool>*>(context);
                          idle.store(true);
                          idle.notify_one();
                          return Result<void>::success();
                      },
                      nullptr, cancel.get_token()});
        idle.store(true);
        idle.notify_one();
        canceller.join();
        require(!cancelled && cancelled.error && cancelled.error->type == "cancelled",
                "Idle HTTP cancellation must retain its semantic error");
        require(std::chrono::steady_clock::now() - cancelled_at < std::chrono::milliseconds(500),
                "Cancel waited for progress polling or the server's next SSE event");

        std::cout << "Model protocol endpoint client request tests passed\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
