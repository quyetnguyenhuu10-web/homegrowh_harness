#pragma once

#include <chrono>
#include <concepts>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <map>
#include <span>
#include <string>
#include <utility>
#include <variant>
#include <vector>

namespace message_hub {

using Bytes = std::vector<std::uint8_t>;
struct DataValue {
    using Array = std::vector<DataValue>;
    using Object = std::map<std::string, DataValue>;
    using Value = std::variant<std::nullptr_t, bool, std::int64_t, double,
                               std::string, Bytes, Array, Object>;
    Value value = nullptr;
    DataValue() = default;
    DataValue(std::nullptr_t) : value(nullptr) {}
    DataValue(bool input) : value(input) {}
    template<std::integral T> requires (!std::same_as<T, bool>)
    DataValue(T input) : value(static_cast<std::int64_t>(input)) {}
    DataValue(double input) : value(input) {}
    DataValue(std::string input) : value(std::move(input)) {}
    DataValue(const char* input) : value(std::string(input)) {}
    DataValue(Bytes input) : value(std::move(input)) {}
    DataValue(Array input) : value(std::move(input)) {}
    DataValue(Object input) : value(std::move(input)) {}
    DataValue(std::initializer_list<std::pair<const std::string, DataValue>> fields)
        : value(Object(fields)) {}
};

struct Error {
    std::string source;
    std::string operation;
    std::string type;
    std::string message;
    std::vector<DataValue> data;
    std::vector<Error> causes;
};

template <class T>
struct Result {
    std::optional<T> value;
    std::optional<Error> error;
    [[nodiscard]] bool ok() const noexcept { return value.has_value() && !error; }
    static Result success(T result) { return {std::move(result), std::nullopt}; }
    static Result failure(Error failure) { return {std::nullopt, std::move(failure)}; }
};

using Status = Result<bool>;

struct Config {
    // Windows: full Named Pipe path; Linux: full Unix Domain Socket path.
    std::string endpoint;
    std::size_t workers = 1;
    std::size_t max_queued_per_address = 1024;
    std::size_t max_inflight_per_worker = 1024;
    std::chrono::milliseconds ack_timeout{5000};
};

enum class MessageKind { data, receipt };

struct Message {
    MessageKind kind = MessageKind::data;
    std::string address;
    std::string message_id;
    Bytes payload;
    // Nonempty for receipts only: accepted, delivered, unconfirmed, failed.
    std::string status;
};

class Server {
public:
    explicit Server(Config config);
    ~Server();
    Server(const Server&) = delete;
    Server& operator=(const Server&) = delete;

    // Starts the listener, N delivery workers and one reader per connection.
    [[nodiscard]] Status start();
    // Explicit shutdown. May be called repeatedly.
    void stop() noexcept;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

class Client {
public:
    static Result<std::unique_ptr<Client>> connect(const std::string& endpoint);
    ~Client();
    Client(const Client&) = delete;
    Client& operator=(const Client&) = delete;

    // Handle is bound to this connection. ipc.control is reserved.
    [[nodiscard]] Result<std::string> register_address(const std::string& address);
    [[nodiscard]] Result<std::string> send(const std::string& address,
                                           std::span<const std::uint8_t> payload,
                                           std::optional<std::string> reply_address = std::nullopt);
    // Blocks without busy polling; timeout_ms == -1 means unlimited.
    // A data ACK is written after the entire frame is received and before returning.
    [[nodiscard]] Result<Message> receive(const std::string& handle,
                                           std::int64_t timeout_ms = -1);
    [[nodiscard]] Status unregister(const std::string& handle);
    void close() noexcept;

private:
    struct Impl;
    explicit Client(std::unique_ptr<Impl> impl);
    std::unique_ptr<Impl> impl_;
};

} // namespace message_hub
