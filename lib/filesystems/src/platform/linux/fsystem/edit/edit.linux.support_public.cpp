#include "edit.linux.support_public.h"
#include "../watcher/linux_watcher.h"
#include <exception>
#include <thread>
#include <chrono>
#include <pthread.h>
#include <fsystem/edit/edit_detail.h>
#include <config/edit_config.shared_leaf.h>
#include <cstddef>
#include <memory>
#include <unistd.h>
#include <atomic>
#include <algorithm>
#include <cstdint>
#include <filesystem>
#include <string>
#include <string_view>
#include <cerrno>
#include <fcntl.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <limits>
#include <span>
#include <utility>
#include <vector>

namespace fsystem::linux
{
inline constexpr int edit_watcher_timeout = std::numeric_limits<int>::max();

inline constexpr std::uint32_t watcher_thread_exception_error = std::numeric_limits<std::uint32_t>::max();

inline constexpr std::uint32_t watcher_stop_timeout_ms = 10000;

/*
 * Internal watcher owner used by edit.  It keeps the native state and
 * the thread lifecycle out of fsystem/watcher/watcher.h.
 */
class edit_watcher
{
  public:
    explicit edit_watcher(std::span<const std::filesystem::path> paths);

    edit_watcher(const edit_watcher&) = delete;
    edit_watcher& operator=(const edit_watcher&) = delete;

    ~edit_watcher() noexcept;

    void stop() noexcept;

    bool finished_before_ready() const noexcept;
    bool cancellation_requested() const noexcept;
    bool file_changed() const noexcept;
    bool timeout_requested() const noexcept;
    bool cleanup_timed_out() const noexcept;
    bool timed_out() const noexcept;
    bool has_exception() const noexcept;

    const WatcherResult& result() const noexcept;
    std::exception_ptr exception() const noexcept;

    watcher_common::WatcherState& state() noexcept;
    const watcher_common::WatcherState& state() const noexcept;

  private:
    watcher_common::WatcherState state_;
    WatcherResult result_{};
    std::exception_ptr exception_;
    std::thread thread_;
    std::atomic_bool stop_started_{false};
};
} // namespace fsystem::linux

namespace fsystem::linux
{
edit_watcher::edit_watcher(std::span<const std::filesystem::path> paths)
    : thread_(
          [this, paths]
          {
              try
              {
                  result_ = watcher_common::watcher_files(paths, edit_watcher_timeout, &state_);
              }
              catch (...)
              {
                  exception_ = std::current_exception();
                  state_.finished.store(true, std::memory_order_release);
              }
          })
{
    /*
     * This wait also covers a watcher that fails before it can publish
     * ready.  The edit caller can then report the startup error safely.
     */
    while (!state_.ready.load(std::memory_order_acquire) && !state_.finished.load(std::memory_order_acquire))
    {
        std::this_thread::yield();
    }
}

edit_watcher::~edit_watcher() noexcept { stop(); }

void edit_watcher::stop() noexcept
{
    bool expected = false;

    if (!stop_started_.compare_exchange_strong(expected, true, std::memory_order_acq_rel,
                                               std::memory_order_acquire))
    {
        return;
    }

    watcher_common::request_watcher_stop(state_);

    const auto deadline =
        std::chrono::steady_clock::now() + std::chrono::milliseconds(watcher_stop_timeout_ms);

    while (thread_.joinable() && !state_.finished.load(std::memory_order_acquire) &&
           std::chrono::steady_clock::now() < deadline)
    {
        std::this_thread::yield();
    }

    if (thread_.joinable() && !state_.finished.load(std::memory_order_acquire))
    {
        (void)::pthread_cancel(thread_.native_handle());
    }

    if (thread_.joinable())
        thread_.join();
}

bool edit_watcher::finished_before_ready() const noexcept
{
    return state_.finished.load(std::memory_order_acquire) && !state_.ready.load(std::memory_order_acquire);
}

bool edit_watcher::cancellation_requested() const noexcept
{
    return state_.cancel_requested.load(std::memory_order_acquire);
}

bool edit_watcher::file_changed() const noexcept
{
    return state_.file_changed.load(std::memory_order_acquire);
}

bool edit_watcher::timeout_requested() const noexcept
{
    return state_.timeout_requested.load(std::memory_order_acquire);
}

bool edit_watcher::timed_out() const noexcept { return timeout_requested(); }

bool edit_watcher::cleanup_timed_out() const noexcept
{
    return state_.cleanup_timed_out.load(std::memory_order_acquire);
}

bool edit_watcher::has_exception() const noexcept { return exception_ != nullptr; }

const WatcherResult& edit_watcher::result() const noexcept { return result_; }

std::exception_ptr edit_watcher::exception() const noexcept { return exception_; }

watcher_common::WatcherState& edit_watcher::state() noexcept { return state_; }

const watcher_common::WatcherState& edit_watcher::state() const noexcept { return state_; }
} // namespace fsystem::linux

// Linux edit owns its stream, temporary file and commit guard for the entire batch.
// These helpers are private to this Public group: cancellation and rename must
// share one lifetime and must not form a chain of dependent leaf operations.

namespace fsystem::linux::detail
{
class fd_handle
{
  public:
    constexpr fd_handle() noexcept = default;
    constexpr fd_handle(std::nullptr_t) noexcept {}

    explicit constexpr fd_handle(int value) noexcept : value_(value) {}

    constexpr int get() const noexcept { return value_; }

    constexpr explicit operator bool() const noexcept { return value_ >= 0; }

    friend constexpr bool operator==(fd_handle lhs, fd_handle rhs) noexcept
    {
        return lhs.value_ == rhs.value_;
    }

    friend constexpr bool operator==(fd_handle lhs, std::nullptr_t) noexcept { return lhs.value_ < 0; }

    friend constexpr bool operator==(std::nullptr_t, fd_handle rhs) noexcept { return rhs == nullptr; }

    friend constexpr bool operator!=(fd_handle lhs, std::nullptr_t) noexcept { return !(lhs == nullptr); }

    friend constexpr bool operator!=(std::nullptr_t, fd_handle rhs) noexcept { return !(rhs == nullptr); }

  private:
    int value_{-1};
};

struct fd_deleter
{
    using pointer = fd_handle;

    void operator()(pointer handle) const noexcept
    {
        if (handle != nullptr)
            (void)::close(handle.get());
    }
};

using unique_fd = std::unique_ptr<int, fd_deleter>;
} // namespace fsystem::linux::detail

namespace fsystem::linux::detail
{
using watcher_state = fsystem::linux::watcher_common::WatcherState;

inline bool cancellation_requested(const watcher_state& state) noexcept
{
    return state.cancel_requested.load(std::memory_order_acquire);
}

inline bool timeout_requested(const watcher_state& state) noexcept
{
    return state.timeout_requested.load(std::memory_order_acquire);
}

inline bool begin_commit(watcher_state& state) noexcept
{
    return fsystem::linux::watcher_common::begin_edit_commit(state);
}

inline void mark_committed(watcher_state& state) noexcept
{
    fsystem::linux::watcher_common::mark_edit_committed(state);
}

inline void prepare_next_edit(watcher_state& state) noexcept
{
    fsystem::linux::watcher_common::prepare_next_edit(state);
}
} // namespace fsystem::linux::detail

namespace fsystem::linux::detail
{
class source_file
{
  public:
    bool open(const std::filesystem::path& path, std::uint32_t& error);

    void reset() noexcept;

    std::uint64_t size() const noexcept;

    template <typename callback_type>
    bool for_each_chunk(callback_type&& callback, watcher_state& watcher_state, std::uint32_t& error)
    {
        if (cancellation_requested(watcher_state))
            return false;

        if (!rewind(error))
            return false;

        constexpr std::size_t stream_chunk_capacity = fsystem::config::edit_stream_chunk_capacity;

        std::string chunk(stream_chunk_capacity, '\0');
        std::uint64_t position = 0;

        while (position < size_)
        {
            if (cancellation_requested(watcher_state))
                return false;

            const std::size_t requested = static_cast<std::size_t>(
                std::min(size_ - position, static_cast<std::uint64_t>(stream_chunk_capacity)));

            std::size_t filled = 0;

            if (!read_chunk(chunk.data(), requested, filled, watcher_state, error))
            {
                return false;
            }

            if (!callback(position, std::string_view(chunk.data(), filled)))
            {
                return true;
            }

            if (cancellation_requested(watcher_state))
                return false;

            position += filled;
        }

        return true;
    }

  private:
    bool rewind(std::uint32_t& error);

    bool read_chunk(char* buffer, std::size_t requested, std::size_t& filled, watcher_state& watcher_state,
                    std::uint32_t& error);

    unique_fd handle_{fd_handle{}};
    std::uint64_t size_ = 0;
};
} // namespace fsystem::linux::detail

namespace fsystem::linux::detail
{
class temporary_file
{
  public:
    temporary_file() noexcept = default;
    ~temporary_file() noexcept { discard(); }

    temporary_file(const temporary_file&) = delete;
    temporary_file& operator=(const temporary_file&) = delete;

    bool create(const std::filesystem::path& source_path, std::uint32_t& error);

    int get() const noexcept { return handle_.get().get(); }

    const std::filesystem::path& file_path() const noexcept { return path_; }

    void close() noexcept { handle_.reset(); }

    void discard() noexcept;

    void commit_success() noexcept;

  private:
    unique_fd handle_{fd_handle{}};
    std::filesystem::path path_;
};

bool prepare_temp_file(const std::filesystem::path& path, source_file& source, std::uint64_t first_occurrence,
                       std::size_t old_data_size, const std::string& new_data, watcher_state& watcher_state,
                       temporary_file& temp, std::uint32_t& error);
} // namespace fsystem::linux::detail

namespace fsystem::linux::detail
{
bool source_file::open(const std::filesystem::path& path, std::uint32_t& error)
{
    handle_.reset();

    const int raw_fd = ::open(path.c_str(), O_RDONLY | O_CLOEXEC);

    if (raw_fd < 0)
    {
        error = static_cast<std::uint32_t>(errno);
        return false;
    }

    handle_.reset(fd_handle{raw_fd});

    struct stat file_status{};

    if (::fstat(handle_.get().get(), &file_status) < 0)
    {
        error = static_cast<std::uint32_t>(errno);
        handle_.reset();
        return false;
    }

    if (file_status.st_size < 0)
    {
        error = EOVERFLOW;
        handle_.reset();
        return false;
    }

    size_ = static_cast<std::uint64_t>(file_status.st_size);
    return true;
}

void source_file::reset() noexcept
{
    handle_.reset();
    size_ = 0;
}

std::uint64_t source_file::size() const noexcept { return size_; }

bool source_file::rewind(std::uint32_t& error)
{
    if (::lseek(handle_.get().get(), 0, SEEK_SET) < 0)
    {
        error = static_cast<std::uint32_t>(errno);
        return false;
    }

    return true;
}

bool source_file::read_chunk(char* buffer, std::size_t requested, std::size_t& filled,
                             watcher_state& watcher_state, std::uint32_t& error)
{
    filled = 0;

    while (filled < requested)
    {
        if (cancellation_requested(watcher_state))
            return false;

        const ssize_t bytes_read = ::read(handle_.get().get(), buffer + filled, requested - filled);

        if (bytes_read < 0)
        {
            if (errno == EINTR)
                continue;

            error = static_cast<std::uint32_t>(errno);
            return false;
        }

        if (bytes_read == 0)
        {
            error = EIO;
            return false;
        }

        filled += static_cast<std::size_t>(bytes_read);

        if (cancellation_requested(watcher_state))
            return false;
    }

    return true;
}
} // namespace fsystem::linux::detail

namespace fsystem::linux::detail
{
namespace
{
bool write_bytes(int file_descriptor, std::string_view data, watcher_state& watcher_state,
                 std::uint32_t& error)
{
    std::size_t position = 0;

    while (position < data.size())
    {
        if (cancellation_requested(watcher_state))
            return false;

        const std::size_t bytes_to_write =
            std::min(data.size() - position, static_cast<std::size_t>(std::numeric_limits<ssize_t>::max()));

        const ssize_t bytes_written = ::write(file_descriptor, data.data() + position, bytes_to_write);

        if (bytes_written < 0)
        {
            if (errno == EINTR)
                continue;

            error = static_cast<std::uint32_t>(errno);
            return false;
        }

        if (bytes_written == 0)
        {
            error = EIO;
            return false;
        }

        position += static_cast<std::size_t>(bytes_written);

        if (cancellation_requested(watcher_state))
            return false;
    }

    return true;
}
} // namespace

bool temporary_file::create(const std::filesystem::path& source_path, std::uint32_t& error)
{
    discard();

    const std::filesystem::path temp_directory =
        source_path.parent_path().empty() ? std::filesystem::path(".") : source_path.parent_path();

    std::string temp_file_template =
        (temp_directory / (source_path.filename().string() + ".edit-XXXXXX")).string();

    const int raw_fd = ::mkstemp(temp_file_template.data());

    if (raw_fd == -1)
    {
        error = static_cast<std::uint32_t>(errno);
        return false;
    }

    path_ = std::filesystem::path(temp_file_template);
    handle_.reset(fd_handle{raw_fd});
    return true;
}

void temporary_file::discard() noexcept
{
    handle_.reset();

    if (!path_.empty())
        (void)::unlink(path_.c_str());

    path_.clear();
}

void temporary_file::commit_success() noexcept
{
    handle_.reset();
    path_.clear();
}

bool prepare_temp_file(const std::filesystem::path& path, source_file& source, std::uint64_t first_occurrence,
                       std::size_t old_data_size, const std::string& new_data, watcher_state& watcher_state,
                       temporary_file& temp, std::uint32_t& error)
{
    if (!temp.create(path, error))
        return false;

    const auto fail = [&](std::uint32_t failure) noexcept -> bool
    {
        error = failure;
        temp.discard();
        return false;
    };

    const auto cancel = [&]() noexcept -> bool
    {
        temp.discard();
        return false;
    };

    const std::uint64_t replacement_end = first_occurrence + old_data_size;
    bool replacement_written = false;
    bool callback_failed = false;

    const auto write_source_chunk = [&](std::uint64_t offset, std::string_view chunk)
    {
        if (cancellation_requested(watcher_state))
        {
            callback_failed = true;
            return false;
        }

        const std::uint64_t chunk_end = offset + chunk.size();

        if (!replacement_written)
        {
            if (offset < first_occurrence)
            {
                const std::uint64_t prefix_end = std::min(first_occurrence, chunk_end);

                if (!write_bytes(temp.get(), chunk.substr(0, static_cast<std::size_t>(prefix_end - offset)),
                                 watcher_state, error))
                {
                    callback_failed = true;
                    return false;
                }
            }

            if (chunk_end >= first_occurrence)
            {
                if (cancellation_requested(watcher_state))
                {
                    callback_failed = true;
                    return false;
                }

                if (!write_bytes(temp.get(), new_data, watcher_state, error))
                {
                    callback_failed = true;
                    return false;
                }

                replacement_written = true;

                if (chunk_end > replacement_end)
                {
                    const std::uint64_t suffix_start = std::max(offset, replacement_end);

                    if (!write_bytes(temp.get(),
                                     chunk.substr(static_cast<std::size_t>(suffix_start - offset)),
                                     watcher_state, error))
                    {
                        callback_failed = true;
                        return false;
                    }
                }
            }
        }
        else if (chunk_end > replacement_end)
        {
            const std::uint64_t suffix_start = std::max(offset, replacement_end);

            if (!write_bytes(temp.get(), chunk.substr(static_cast<std::size_t>(suffix_start - offset)),
                             watcher_state, error))
            {
                callback_failed = true;
                return false;
            }
        }

        return true;
    };

    if (!source.for_each_chunk(write_source_chunk, watcher_state, error))
    {
        if (cancellation_requested(watcher_state))
            return cancel();

        return fail(error);
    }

    if (source.size() == 0 && first_occurrence == 0 && old_data_size == 0)
    {
        if (cancellation_requested(watcher_state))
            return cancel();

        if (!write_bytes(temp.get(), new_data, watcher_state, error))
        {
            if (cancellation_requested(watcher_state))
                return cancel();

            return fail(error);
        }

        replacement_written = true;
    }

    if (callback_failed || !replacement_written)
    {
        if (cancellation_requested(watcher_state))
            return cancel();

        return fail(callback_failed ? error : EINVAL);
    }

    if (cancellation_requested(watcher_state))
        return cancel();

    if (::fsync(temp.get()) < 0)
        return fail(static_cast<std::uint32_t>(errno));

    if (cancellation_requested(watcher_state))
        return cancel();

    /* The final file-changed guard belongs to commit_replace(). */
    return true;
}
} // namespace fsystem::linux::detail

namespace fsystem::linux::detail
{
bool commit_replace(const std::filesystem::path& path, source_file& source, temporary_file& temp,
                    watcher_state& watcher_state, bool& replace_attempted, std::uint32_t& error)
{
    if (watcher_state.file_changed.load(std::memory_order_acquire))
    {
        temp.discard();
        return false;
    }

    if (cancellation_requested(watcher_state))
    {
        temp.discard();
        return false;
    }

    /* Timeout and commit race through one atomic final gate. */
    if (!begin_commit(watcher_state))
    {
        temp.discard();
        return false;
    }

    /* Both handles are closed before the irreversible rename. */
    temp.close();
    source.reset();

    replace_attempted = true;

    if (::rename(temp.file_path().c_str(), path.c_str()) < 0)
    {
        error = static_cast<std::uint32_t>(errno);
        temp.discard();
        return false;
    }

    /* rename succeeded: this is the edit linearization point. */
    mark_committed(watcher_state);
    temp.commit_success();
    return true;
}
} // namespace fsystem::linux::detail

namespace fsystem::linux
{
namespace
{
struct edit_item_outcome
{
    EditResult result;
    bool replaced = false;
};

edit_item_outcome edit_one(const EditRequest& request, edit_watcher& watcher_thread)
{
    edit_item_outcome outcome{};
    EditResult& edit_result = outcome.result;
    edit_result.path = request.path;

    auto& watcher_state = watcher_thread.state();
    bool edit_committed = false;

    const auto apply_watcher_timeout = [&]() noexcept -> bool
    {
        if (edit_committed || !watcher_thread.timed_out() || watcher_thread.file_changed() ||
            edit_result.error != 0 || edit_result.note != EditNote::none)
        {
            return false;
        }

        edit_result.error = ETIMEDOUT;
        edit_result.note = EditNote::timeout;
        return true;
    };

    detail::source_file source;

    if (std::uint32_t error = 0; !source.open(request.path, error))
    {
        edit_result.error = error;
        return outcome;
    }

    if (detail::cancellation_requested(watcher_state))
    {
        if (apply_watcher_timeout())
            return outcome;

        edit_result.note = EditNote::file_changed;
        return outcome;
    }

    fsystem::detail::chunk_matcher matcher(request.old_content);

    if (!source.for_each_chunk(
            [&](std::uint64_t offset, std::string_view chunk)
            {
                if (detail::cancellation_requested(watcher_state))
                {
                    return false;
                }

                return matcher.consume(offset, chunk);
            },
            watcher_state, edit_result.error))
    {
        if (apply_watcher_timeout())
            return outcome;

        if (detail::cancellation_requested(watcher_state))
        {
            edit_result.note = EditNote::file_changed;
            return outcome;
        }

        return outcome;
    }

    if (detail::cancellation_requested(watcher_state))
    {
        if (apply_watcher_timeout())
            return outcome;

        edit_result.note = EditNote::file_changed;
        return outcome;
    }

    matcher.finish(source.size());

    if (matcher.invalid())
    {
        edit_result.error = EINVAL;
        return outcome;
    }

    edit_result.note = matcher.note();

    if (edit_result.note != EditNote::none)
        return outcome;

    detail::temporary_file temp;

    const bool prepared = detail::prepare_temp_file(request.path, source, matcher.first_occurrence(),
                                                    request.old_content.size(), request.new_content,
                                                    watcher_state, temp, edit_result.error);

    if (prepared)
    {
        outcome.replaced = detail::commit_replace(request.path, source, temp, watcher_state,
                                                  edit_result.replace_attempted, edit_result.error);

        edit_committed = outcome.replaced;
    }

    if (!edit_committed)
        (void)apply_watcher_timeout();

    if (!outcome.replaced)
    {
        if (edit_result.note == EditNote::none &&
            (watcher_thread.cancellation_requested() || watcher_thread.file_changed()))
        {
            edit_result.note = EditNote::file_changed;
        }
    }

    return outcome;
}

void finalize_watcher_result(const edit_watcher& watcher_thread, std::vector<edit_item_outcome>& outcomes)
{
    for (edit_item_outcome& outcome : outcomes)
    {
        EditResult& edit_result = outcome.result;

        if (watcher_thread.has_exception())
        {
            edit_result.error = watcher_thread_exception_error;
            continue;
        }

        if (watcher_thread.result().error != 0 && !watcher_thread.cleanup_timed_out() &&
            !(outcome.replaced && watcher_thread.result().error == static_cast<std::uint32_t>(ETIMEDOUT)))
        {
            if (edit_result.error == 0)
            {
                edit_result.error = watcher_thread.result().error;
            }

            continue;
        }

        if (!outcome.replaced && edit_result.note == EditNote::none &&
            watcher_thread.result().event_status == EventStatus::HasEvent)
        {
            edit_result.note = EditNote::file_changed;
        }
    }
}
} // namespace

EditResults edit_file(const EditRequests& requests)
{
    EditResults results;

    if (requests.empty())
        return results;

    std::vector<std::filesystem::path> watched_paths;
    watched_paths.reserve(requests.size());

    for (const EditRequest& request : requests)
        watched_paths.push_back(request.path);

    edit_watcher watcher_thread(
        std::span<const std::filesystem::path>(watched_paths.data(), watched_paths.size()));

    std::vector<edit_item_outcome> outcomes;
    outcomes.reserve(requests.size());

    if (watcher_thread.finished_before_ready())
    {
        for (const EditRequest& request : requests)
        {
            edit_item_outcome outcome{};
            outcome.result.path = request.path;

            if (watcher_thread.has_exception())
            {
                outcome.result.error = watcher_thread_exception_error;
            }
            else if (!watcher_thread.cleanup_timed_out())
            {
                outcome.result.error = watcher_thread.result().error;
            }

            outcomes.push_back(std::move(outcome));
        }
    }
    else
    {
        for (const EditRequest& request : requests)
        {
            outcomes.push_back(edit_one(request, watcher_thread));
            detail::prepare_next_edit(watcher_thread.state());
        }
    }

    /* One cancellation/cleanup for the complete batch. */
    watcher_thread.stop();
    finalize_watcher_result(watcher_thread, outcomes);

    results.reserve(outcomes.size());

    for (edit_item_outcome& outcome : outcomes)
        results.push_back(std::move(outcome.result));

    return results;
}

EditResult edit_file(const std::filesystem::path& path, const std::string& old_data,
                     const std::string& new_data)
{
    const EditRequests requests{EditRequest{path, old_data, new_data}};

    EditResults results = edit_file(requests);

    return results.empty() ? EditResult{path} : std::move(results.front());
}
} // namespace fsystem::linux
