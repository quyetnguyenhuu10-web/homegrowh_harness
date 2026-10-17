#include <event_port>

#include <utility>

namespace event_port
{
    Reference::Reference(std::string&& type, std::string&& value) noexcept
        : type(std::move(type)),
          value(std::move(value))
    {
    }

    Event::Event(
        std::uint64_t sequence,
        std::chrono::system_clock::time_point timestamp,
        std::string&& package,
        Level level,
        std::string&& type,
        References&& references,
        nlohmann::json&& data)
        : sequence(sequence),
          timestamp(timestamp),
          package(std::move(package)),
          level(level),
          type(std::move(type)),
          references(std::move(references)),
          data(std::move(data))
    {
    }
}
