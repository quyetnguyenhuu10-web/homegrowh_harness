#pragma once
#include <atomic>
#include <cstddef>
#include <type_traits>

// @shared-leaf-reason: Every independent leaf must capture native errors at the OS call site while creating
// the same six-field sandbox Error envelope, including original codes and paths.
// @shared-leaf-alternatives: Public orchestration cannot manufacture errors before a failing leaf returns and
// private copies would duplicate schema semantics; this immutable formatting primitive has no workflow or
// state.

#include <sandbox>

#include <filesystem>
#include <cstddef>
#include <optional>
#include <string>
#include <string_view>
#include <system_error>
#include <utility>

namespace sandbox::detail
{
// This six-field recursive comparison is shared by the native I/O workers
// and the callback error recorder. Equality is a property of Error, not
// of a specific pipe/thread leaf; preserve the full causes/data identity.
inline bool same_error(const Error& left, const Error& right)
{
    if (left.source != right.source || left.operation != right.operation || left.type != right.type ||
        left.message != right.message || left.data != right.data || left.causes.size() != right.causes.size())
        return false;
    for (std::size_t index = 0; index < left.causes.size(); ++index)
    {
        if (!same_error(left.causes[index], right.causes[index]))
            return false;
    }
    return true;
}

inline bool io_already_observed(const Error& error, const std::optional<Error>& observed)
{
    if (!observed)
        return false;
    if (same_error(error, *observed))
        return true;
    if (observed->source == "sandbox" && observed->operation == "process_io")
    {
        for (const auto& cause : observed->causes)
        {
            if (same_error(error, cause))
                return true;
        }
    }
    return false;
}

inline std::string error_api_name(std::string_view operation)
{
    return std::string(operation.substr(0, operation.find('(')));
}

inline std::string error_path_text(const std::filesystem::path& path)
{
    const std::u8string value = path.u8string();
    return std::string(reinterpret_cast<const char*>(value.data()), value.size());
}

inline Error make_error(std::string operation, std::string type, std::string message,
                        nlohmann::json data = nullptr, std::vector<Error> causes = {})
{
    nlohmann::json::array_t data_items;
    if (!data.is_null())
    {
        if (data.is_array())
            data_items = std::move(data).get<nlohmann::json::array_t>();
        else
            data_items.push_back(std::move(data));
    }

    return Error{
        "sandbox",          std::move(operation),  std::move(type),
        std::move(message), std::move(data_items), std::move(causes),
    };
}

inline Error make_system_error(std::string_view operation, const std::error_code& code,
                               const std::filesystem::path* path = nullptr)
{
    nlohmann::json data = {
        {"code", code.value()},
        {"category", code.category().name()},
        {"api", error_api_name(operation)},
    };
    if (path != nullptr)
        data["path"] = error_path_text(*path);

    return make_error(std::string(operation), "system_error", code.message(), std::move(data));
}

inline Error make_system_error(std::string_view operation, const std::error_code& code,
                               const std::filesystem::path& path)
{
    return make_system_error(operation, code, &path);
}

inline Error make_system_error(std::string_view operation, const std::error_code& code,
                               const std::optional<std::filesystem::path>& path)
{
    return make_system_error(operation, code, path ? &*path : nullptr);
}

inline Error make_native_error(std::string_view operation, std::uint32_t code,
                               const std::filesystem::path* path = nullptr)
{
    Error error =
        make_system_error(operation, std::error_code(static_cast<int>(code), std::system_category()), path);
    error.data.front()["code"] = code;
    return error;
}

inline Error make_native_error(std::string_view operation, std::uint32_t code,
                               const std::filesystem::path& path)
{
    return make_native_error(operation, code, &path);
}

inline Error make_native_error(std::string_view operation, std::uint32_t code,
                               const std::optional<std::filesystem::path>& path)
{
    return make_native_error(operation, code, path ? &*path : nullptr);
}

inline void merge_error(std::optional<Error>& destination, Error error, std::string operation,
                        std::string message)
{
    if (!destination)
    {
        destination = std::move(error);
        return;
    }
    std::vector<Error> causes;
    causes.reserve(2);
    causes.push_back(std::move(*destination));
    causes.push_back(std::move(error));
    destination =
        make_error(std::move(operation), "dependency_error", std::move(message), nullptr, std::move(causes));
}
} // namespace sandbox::detail

// Thread-safe native failure capture shares the same error authority, not another Shared Leaf.
namespace sandbox::detail
{
// Workers retain native facts plus callback errors. No exception channel exists.
template <class Code> class io_failure final
{
  public:
    explicit io_failure(Code code = 0) noexcept : code_(code) {}

    void store(Code code, std::memory_order order = std::memory_order_relaxed) noexcept
    {
        code_.store(code, order);
    }

    void record_no_progress(std::size_t offset, std::size_t requested) noexcept
    {
        offset_.store(offset, std::memory_order_relaxed);
        requested_.store(requested, std::memory_order_relaxed);
        no_progress_.store(true, std::memory_order_release);
    }

    void record_error(Error error)
    {
        lock_error();
        callback_error_ = std::move(error);
        error_lock_.clear(std::memory_order_release);
        error_recorded_.store(true, std::memory_order_release);
    }

    bool failed() const noexcept
    {
        return code_.load(std::memory_order_relaxed) != 0 || no_progress_.load(std::memory_order_acquire) ||
               error_recorded_.load(std::memory_order_acquire);
    }

    [[nodiscard]] std::optional<Error> observe(const char* operation,
                                               const std::error_category& category) const
    {
        std::vector<Error> errors;
        const Code code = code_.load(std::memory_order_relaxed);
        if (code != 0)
        {
            if constexpr (std::is_unsigned_v<Code>)
                errors.push_back(make_native_error(operation, code));
            else
                errors.push_back(make_system_error(operation, std::error_code(code, category)));
        }
        if (no_progress_.load(std::memory_order_acquire))
        {
            errors.push_back(make_error(operation, "io_error", "Write completed without making progress",
                                        {{"api", error_api_name(operation)},
                                         {"offset", offset_.load(std::memory_order_relaxed)},
                                         {"requested", requested_.load(std::memory_order_relaxed)},
                                         {"written", 0}}));
        }
        lock_error();
        const auto callback_error = callback_error_;
        error_lock_.clear(std::memory_order_release);
        if (callback_error)
            errors.push_back(*callback_error);

        if (errors.empty())
            return std::nullopt;
        if (errors.size() == 1)
            return std::move(errors.front());
        return make_error(operation, "dependency_error", "Multiple I/O failures were observed", nullptr,
                          std::move(errors));
    }

  private:
    void lock_error() const noexcept
    {
        while (error_lock_.test_and_set(std::memory_order_acquire))
        {
        }
    }

    std::atomic<Code> code_{0};
    std::atomic<bool> no_progress_{false};
    std::atomic<std::size_t> offset_{0};
    std::atomic<std::size_t> requested_{0};
    mutable std::atomic_flag error_lock_ = ATOMIC_FLAG_INIT;
    std::optional<Error> callback_error_;
    std::atomic<bool> error_recorded_{false};
};
} // namespace sandbox::detail
