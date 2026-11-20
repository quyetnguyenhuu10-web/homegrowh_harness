#include "windows_watcher.h"

#ifndef NOMINMAX
#define NOMINMAX
#endif

#include "windows_watcher.h"

#include <Windows.h>

#include <cstddef>
#include <memory>
#include <string>
#include <vector>

namespace fsystem::windows::watcher_common::detail
{
inline constexpr std::size_t event_buffer_capacity = 64 * 1024;
inline constexpr ULONG max_completion_entries = 10;
inline constexpr ULONG_PTR directory_completion_key = 1001;
inline constexpr ULONG_PTR cancellation_completion_key = 1002;

struct handle_deleter
{
    using pointer = HANDLE;

    void operator()(pointer handle) const noexcept;
};

using unique_handle = std::unique_ptr<void, handle_deleter>;

struct read_operation
{
    OVERLAPPED overlapped{};
    std::vector<std::byte> buffer;

    explicit read_operation(std::size_t capacity);
};

struct directory_watch
{
    unique_handle directory_handle{nullptr};
    std::wstring watched_file_name;
    read_operation operation;
    bool pending = false;

    explicit directory_watch(std::wstring file_name);

    directory_watch(const directory_watch&) = delete;
    directory_watch& operator=(const directory_watch&) = delete;
    directory_watch(directory_watch&&) = default;
    directory_watch& operator=(directory_watch&&) = default;
};

class watcher_state_guard
{
  public:
    explicit watcher_state_guard(WatcherState* state) noexcept;

    watcher_state_guard(const watcher_state_guard&) = delete;
    watcher_state_guard& operator=(const watcher_state_guard&) = delete;

    ~watcher_state_guard() noexcept;

  private:
    WatcherState* state_;
};

class watcher_stop_signal_guard
{
  public:
    watcher_stop_signal_guard(WatcherState* state, HANDLE io_completion_port) noexcept;

    watcher_stop_signal_guard(const watcher_stop_signal_guard&) = delete;

    watcher_stop_signal_guard& operator=(const watcher_stop_signal_guard&) = delete;

    ~watcher_stop_signal_guard() noexcept;

  private:
    WatcherState* state_;
};

bool stop_requested(const WatcherState* state) noexcept;

bool publish_file_changed(WatcherState* state) noexcept;

struct watch_context
{
    HANDLE io_completion_port;
    std::vector<directory_watch>& directories;
    DWORD timeout;
    WatcherState* state;
};

DWORD submit_directory_read(directory_watch& directory);

bool finish_pending_io(HANDLE io_completion_port, std::vector<directory_watch>& directories,
                       WatcherState* state, WatcherResult& watcher_result) noexcept;

void parse_directory_events(const std::vector<std::byte>& event_buffer, const std::wstring& watched_file_name,
                            WatcherState* state, bool& target_file_changed) noexcept;

WatcherResult run_watch_loop(const watch_context& context);
} // namespace fsystem::windows::watcher_common::detail

#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <Windows.h>

#include <cstdint>
#include <filesystem>
#include <memory>
#include <string>
#include <vector>

namespace fsystem::windows::watcher_common
{
WatcherResult watcher_files(std::span<const std::filesystem::path> paths, int timeout_f, WatcherState* state)
{
    WatcherResult watcher_result{};
    detail::watcher_state_guard state_guard(state);

    if (timeout_f < 0 || paths.empty())
    {
        watcher_result.error = ERROR_INVALID_PARAMETER;
        return watcher_result;
    }

    const std::uint32_t timeout = static_cast<std::uint32_t>(timeout_f);

    std::vector<detail::directory_watch> directories;
    directories.reserve(paths.size());

    for (const std::filesystem::path& path : paths)
    {
        const std::filesystem::path parent_dir =
            path.parent_path().empty() ? std::filesystem::path(L".") : path.parent_path();

        const std::wstring watched_file_name = path.filename().wstring();

        if (watched_file_name.empty())
        {
            watcher_result.error = ERROR_INVALID_PARAMETER;
            return watcher_result;
        }

        directories.emplace_back(watched_file_name);

        HANDLE directory_handle = CreateFileW(
            parent_dir.c_str(), FILE_LIST_DIRECTORY, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED, nullptr);

        if (directory_handle == INVALID_HANDLE_VALUE)
        {
            watcher_result.error = GetLastError();
            return watcher_result;
        }

        directories.back().directory_handle.reset(directory_handle);
    }

    detail::unique_handle io_completion_port(
        CreateIoCompletionPort(directories.front().directory_handle.get(), nullptr,
                               reinterpret_cast<ULONG_PTR>(&directories.front()), 0));

    if (io_completion_port.get() == nullptr)
    {
        watcher_result.error = GetLastError();
        return watcher_result;
    }

    for (std::size_t index = 1; index < directories.size(); ++index)
    {
        if (CreateIoCompletionPort(directories[index].directory_handle.get(), io_completion_port.get(),
                                   reinterpret_cast<ULONG_PTR>(&directories[index]), 0) == nullptr)
        {
            watcher_result.error = GetLastError();
            return watcher_result;
        }
    }

    detail::watcher_stop_signal_guard stop_signal_guard(state, io_completion_port.get());

    const detail::watch_context context{io_completion_port.get(), directories, static_cast<DWORD>(timeout),
                                        state};

    return detail::run_watch_loop(context);
}

WatcherResult watcher_file(const std::filesystem::path& path, int timeout_f, WatcherState* state)
{
    return watcher_files(std::span<const std::filesystem::path>(&path, 1), timeout_f, state);
}
} // namespace fsystem::windows::watcher_common

#include <array>
#include <cstddef>

namespace fsystem::windows::watcher_common::detail
{
WatcherResult run_watch_loop(const watch_context& context)
{
    WatcherResult watcher_result{};
    bool target_file_changed = false;

    const auto finish_without_error = [&]()
    {
        watcher_result.event_status = target_file_changed ? EventStatus::HasEvent : EventStatus::NoEvent;
        watcher_result.error = ERROR_SUCCESS;
        return watcher_result;
    };

    for (directory_watch& directory : context.directories)
    {
        const DWORD submit_error = submit_directory_read(directory);

        if (submit_error != ERROR_SUCCESS)
        {
            watcher_result.error = submit_error;
            (void)finish_pending_io(context.io_completion_port, context.directories, context.state,
                                    watcher_result);
            return watcher_result;
        }
    }

    if (context.state != nullptr)
    {
        context.state->ready.store(true, std::memory_order_release);
    }

    const ULONGLONG wait_started_at = GetTickCount64();

    try
    {
        while (true)
        {
            const ULONGLONG elapsed = GetTickCount64() - wait_started_at;

            const DWORD remaining_timeout =
                elapsed >= context.timeout ? 0 : static_cast<DWORD>(context.timeout - elapsed);

            std::array<OVERLAPPED_ENTRY, max_completion_entries> completions{};

            ULONG entries_removed = 0;

            const BOOL got_events = GetQueuedCompletionStatusEx(context.io_completion_port,
                                                                completions.data(), max_completion_entries,
                                                                &entries_removed, remaining_timeout, FALSE);

            if (got_events == FALSE)
            {
                const DWORD wait_error = GetLastError();

                if (wait_error == WAIT_TIMEOUT)
                {
                    if (!stop_requested(context.state))
                    {
                        (void)request_edit_timeout(context.state);
                    }

                    if (!finish_pending_io(context.io_completion_port, context.directories, context.state,
                                           watcher_result))
                    {
                        return watcher_result;
                    }

                    return finish_without_error();
                }

                if (!finish_pending_io(context.io_completion_port, context.directories, context.state,
                                       watcher_result))
                {
                    return watcher_result;
                }

                watcher_result.event_status = EventStatus::None;
                watcher_result.error = wait_error;
                return watcher_result;
            }

            if (entries_removed == 0)
                continue;

            std::array<directory_watch*, max_completion_entries> dequeued_directories{};

            std::size_t cancellation_index = entries_removed;

            std::size_t first_directory_index = entries_removed;

            for (std::size_t index = 0; index < entries_removed; ++index)
            {
                if (completions[index].lpCompletionKey == cancellation_completion_key &&
                    cancellation_index == entries_removed)
                {
                    cancellation_index = index;
                }

                if (completions[index].lpCompletionKey != cancellation_completion_key)
                {
                    auto* directory = reinterpret_cast<directory_watch*>(completions[index].lpCompletionKey);

                    if (directory != nullptr &&
                        completions[index].lpOverlapped == &directory->operation.overlapped &&
                        directory->pending)
                    {
                        /*
                         * GetQueuedCompletionStatusEx has already removed
                         * this completion from the IOCP.  Clear pending
                         * now, before any cancellation/early-return path,
                         * so finish_pending_io() never waits for a packet
                         * that is already present in this batch.
                         */
                        directory->pending = false;
                        dequeued_directories[index] = directory;

                        if (first_directory_index == entries_removed)
                            first_directory_index = index;
                    }
                }
            }

            if (cancellation_index < first_directory_index)
            {
                if (!finish_pending_io(context.io_completion_port, context.directories, context.state,
                                       watcher_result))
                {
                    return watcher_result;
                }

                return finish_without_error();
            }

            for (std::size_t index = 0; index < entries_removed; ++index)
            {
                const OVERLAPPED_ENTRY& completion = completions[index];

                if (completion.lpCompletionKey == cancellation_completion_key)
                {
                    continue;
                }

                auto* directory = dequeued_directories[index];

                if (directory == nullptr)
                {
                    continue;
                }

                const DWORD bytes_transferred = static_cast<DWORD>(completion.dwNumberOfBytesTransferred);

                if (bytes_transferred != 0 && bytes_transferred > directory->operation.buffer.size())
                {
                    watcher_result.event_status = EventStatus::None;
                    watcher_result.error = ERROR_INVALID_DATA;

                    (void)finish_pending_io(context.io_completion_port, context.directories, context.state,
                                            watcher_result);
                    return watcher_result;
                }

                if (bytes_transferred != 0)
                {
                    directory->operation.buffer.resize(bytes_transferred);

                    parse_directory_events(directory->operation.buffer, directory->watched_file_name,
                                           context.state, target_file_changed);
                }

                if (target_file_changed)
                {
                    if (!finish_pending_io(context.io_completion_port, context.directories, context.state,
                                           watcher_result))
                    {
                        return watcher_result;
                    }

                    return finish_without_error();
                }

                const DWORD rearm_error = submit_directory_read(*directory);

                if (rearm_error != ERROR_SUCCESS)
                {
                    watcher_result.event_status = EventStatus::None;
                    watcher_result.error = rearm_error;

                    (void)finish_pending_io(context.io_completion_port, context.directories, context.state,
                                            watcher_result);
                    return watcher_result;
                }
            }

            if (cancellation_index != entries_removed || stop_requested(context.state))
            {
                if (!finish_pending_io(context.io_completion_port, context.directories, context.state,
                                       watcher_result))
                {
                    return watcher_result;
                }

                return finish_without_error();
            }
        }
    }
    catch (...)
    {
        (void)finish_pending_io(context.io_completion_port, context.directories, context.state,
                                watcher_result);
        throw;
    }
}
} // namespace fsystem::windows::watcher_common::detail

#include <atomic>

namespace fsystem::windows::watcher_common::detail
{
watcher_state_guard::watcher_state_guard(WatcherState* state) noexcept : state_(state)
{
    if (state_ == nullptr)
        return;

    state_->ready.store(false, std::memory_order_release);

    state_->finished.store(false, std::memory_order_release);

    state_->file_changed.store(false, std::memory_order_release);

    /*
     * A WatcherState may be reused by the caller.
     *
     * cancel_requested belongs to the current watcher lifetime,
     * so it must start in the non-cancelled state.
     */
    state_->cancel_requested.store(false, std::memory_order_release);

    state_->timeout_requested.store(false, std::memory_order_release);

    state_->cleanup_timed_out.store(false, std::memory_order_release);

    state_->edit_commit_phase.store(EditCommitPhase::Watching, std::memory_order_release);
}

watcher_state_guard::~watcher_state_guard() noexcept
{
    if (state_ != nullptr)
    {
        state_->finished.store(true, std::memory_order_release);
    }
}

bool stop_requested(const WatcherState* state) noexcept
{
    return state != nullptr && state->stop_requested.load(std::memory_order_acquire);
}

bool publish_file_changed(WatcherState* state) noexcept
{
    if (state == nullptr)
        return true;

    if (state->edit_commit_phase.load(std::memory_order_acquire) != EditCommitPhase::Watching)
    {
        return false;
    }

    /*
     * file_changed is the observable watcher result.
     * cancel_requested is the active cancellation signal consumed by
     * the edit operation. Publish the result first so the edit side
     * cannot observe cancellation without the corresponding state.
     */
    state->file_changed.store(true, std::memory_order_release);

    state->cancel_requested.store(true, std::memory_order_release);

    return true;
}
} // namespace fsystem::windows::watcher_common::detail

namespace fsystem::windows::watcher_common
{
void request_watcher_stop(WatcherState& state) noexcept
{
    state.stop_requested.store(true, std::memory_order_release);

    std::lock_guard<std::mutex> lock(state.stop_signal_mutex);

    if (state.stop_signal != nullptr)
    {
        state.stop_signal(state.stop_signal_context);
    }
}

bool request_edit_timeout(WatcherState* state) noexcept
{
    if (state == nullptr)
        return false;

    if (state->cancel_requested.load(std::memory_order_acquire) ||
        state->file_changed.load(std::memory_order_acquire))
    {
        return false;
    }

    EditCommitPhase expected = EditCommitPhase::Watching;

    if (!state->edit_commit_phase.compare_exchange_strong(
            expected, EditCommitPhase::TimedOut, std::memory_order_acq_rel, std::memory_order_acquire))
    {
        return false;
    }

    state->timeout_requested.store(true, std::memory_order_release);

    state->cancel_requested.store(true, std::memory_order_release);

    return true;
}

bool begin_edit_commit(WatcherState& state) noexcept
{
    if (state.timeout_requested.load(std::memory_order_acquire) ||
        state.file_changed.load(std::memory_order_acquire) ||
        state.cancel_requested.load(std::memory_order_acquire))
    {
        return false;
    }

    EditCommitPhase expected = state.edit_commit_phase.load(std::memory_order_acquire);

    while (expected == EditCommitPhase::Watching || expected == EditCommitPhase::Committed)
    {
        if (state.edit_commit_phase.compare_exchange_weak(
                expected, EditCommitPhase::Committing, std::memory_order_acq_rel, std::memory_order_acquire))
        {
            return true;
        }

        if (state.timeout_requested.load(std::memory_order_acquire) ||
            state.file_changed.load(std::memory_order_acquire) ||
            state.cancel_requested.load(std::memory_order_acquire))
        {
            return false;
        }
    }

    return false;
}

void mark_edit_committed(WatcherState& state) noexcept
{
    state.edit_commit_phase.store(EditCommitPhase::Committed, std::memory_order_release);
}

void prepare_next_edit(WatcherState& state) noexcept
{
    if (state.timeout_requested.load(std::memory_order_acquire) ||
        state.file_changed.load(std::memory_order_acquire) ||
        state.cancel_requested.load(std::memory_order_acquire))
    {
        return;
    }

    EditCommitPhase phase = state.edit_commit_phase.load(std::memory_order_acquire);

    while (phase == EditCommitPhase::Committing)
    {
        if (state.edit_commit_phase.compare_exchange_weak(
                phase, EditCommitPhase::Watching, std::memory_order_acq_rel, std::memory_order_acquire))
        {
            return;
        }

        if (state.timeout_requested.load(std::memory_order_acquire) ||
            state.file_changed.load(std::memory_order_acquire) ||
            state.cancel_requested.load(std::memory_order_acquire))
        {
            return;
        }
    }
}
} // namespace fsystem::windows::watcher_common

#include <atomic>

namespace fsystem::windows::watcher_common::detail
{
namespace
{
void post_cancellation_completion(void* context) noexcept
{
    const HANDLE io_completion_port = static_cast<HANDLE>(context);

    if (io_completion_port == nullptr)
        return;

    (void)PostQueuedCompletionStatus(io_completion_port, 0, cancellation_completion_key, nullptr);
}
} // namespace

watcher_stop_signal_guard::watcher_stop_signal_guard(WatcherState* state, HANDLE io_completion_port) noexcept
    : state_(state)
{
    if (state_ == nullptr)
        return;

    std::lock_guard<std::mutex> lock(state_->stop_signal_mutex);

    state_->stop_signal_context = io_completion_port;
    state_->stop_signal = &post_cancellation_completion;

    if (state_->stop_requested.load(std::memory_order_acquire))
    {
        state_->stop_signal(state_->stop_signal_context);
    }
}

watcher_stop_signal_guard::~watcher_stop_signal_guard() noexcept
{
    if (state_ == nullptr)
        return;

    std::lock_guard<std::mutex> lock(state_->stop_signal_mutex);

    state_->stop_signal = nullptr;
    state_->stop_signal_context = nullptr;
}
} // namespace fsystem::windows::watcher_common::detail

#include <utility>

namespace fsystem::windows::watcher_common::detail
{
void handle_deleter::operator()(pointer handle) const noexcept
{
    if (handle == nullptr || handle == INVALID_HANDLE_VALUE)
        return;

    (void)CloseHandle(handle);
}

read_operation::read_operation(std::size_t capacity) : buffer(capacity) {}

directory_watch::directory_watch(std::wstring file_name)
    : watched_file_name(std::move(file_name)), operation(event_buffer_capacity)
{
}

DWORD submit_directory_read(directory_watch& directory)
{
    directory.operation.overlapped = {};
    directory.operation.buffer.resize(event_buffer_capacity);

    const BOOL started =
        ReadDirectoryChangesW(directory.directory_handle.get(), directory.operation.buffer.data(),
                              static_cast<DWORD>(directory.operation.buffer.size()), FALSE,
                              FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME |
                                  FILE_NOTIFY_CHANGE_LAST_WRITE | FILE_NOTIFY_CHANGE_SIZE,
                              nullptr, &directory.operation.overlapped, nullptr);

    if (started == FALSE)
    {
        const DWORD error = GetLastError();

        if (error != ERROR_IO_PENDING)
            return error;
    }

    directory.pending = true;
    return ERROR_SUCCESS;
}

bool finish_pending_io(HANDLE io_completion_port, std::vector<directory_watch>& directories,
                       WatcherState* state, WatcherResult& watcher_result) noexcept
{
    std::size_t pending_count = 0;

    for (directory_watch& directory : directories)
    {
        if (!directory.pending)
            continue;

        (void)CancelIoEx(directory.directory_handle.get(), &directory.operation.overlapped);
        ++pending_count;
    }

    constexpr DWORD drain_timeout_ms = 10000;

    while (pending_count != 0)
    {
        OVERLAPPED_ENTRY completion{};
        ULONG entries_removed = 0;

        if (!GetQueuedCompletionStatusEx(io_completion_port, &completion, 1, &entries_removed,
                                         drain_timeout_ms, FALSE))
        {
            if (GetLastError() == WAIT_TIMEOUT)
            {
                ::OutputDebugStringW(L"watcher: drain timed out waiting for a "
                                     L"completion packet; the operation was "
                                     L"likely already consumed\n");

                watcher_result.event_status = EventStatus::None;

                watcher_result.error = WAIT_TIMEOUT;

                if (state != nullptr)
                {
                    state->cleanup_timed_out.store(true, std::memory_order_release);
                }
            }

            return false;
        }

        if (entries_removed == 0)
            continue;

        if (completion.lpCompletionKey == cancellation_completion_key)
        {
            continue;
        }

        auto* directory = reinterpret_cast<directory_watch*>(completion.lpCompletionKey);

        if (directory == nullptr || completion.lpOverlapped != &directory->operation.overlapped ||
            !directory->pending)
        {
            continue;
        }

        directory->pending = false;
        --pending_count;
    }

    return true;
}
} // namespace fsystem::windows::watcher_common::detail

#include <cstddef>

namespace fsystem::windows::watcher_common::detail
{
void parse_directory_events(const std::vector<std::byte>& event_buffer, const std::wstring& watched_file_name,
                            WatcherState* state, bool& target_file_changed) noexcept
{
    constexpr std::size_t notify_header_size = offsetof(FILE_NOTIFY_INFORMATION, FileName);

    std::size_t event_offset = 0;

    while (event_offset + notify_header_size <= event_buffer.size())
    {
        const std::size_t remaining_bytes = event_buffer.size() - event_offset;

        const auto* notify_information =
            reinterpret_cast<const FILE_NOTIFY_INFORMATION*>(event_buffer.data() + event_offset);

        const std::size_t record_size =
            notify_information->NextEntryOffset == 0 ? remaining_bytes : notify_information->NextEntryOffset;

        if (record_size < notify_header_size || record_size > remaining_bytes)
        {
            break;
        }

        const std::size_t file_name_bytes = notify_information->FileNameLength;

        if (file_name_bytes % sizeof(WCHAR) != 0 || file_name_bytes > record_size - notify_header_size)
        {
            break;
        }

        const std::size_t file_name_characters = file_name_bytes / sizeof(WCHAR);

        const bool is_target_file =
            file_name_characters == watched_file_name.size() &&
            CompareStringOrdinal(notify_information->FileName, static_cast<int>(file_name_characters),
                                 watched_file_name.data(), static_cast<int>(watched_file_name.size()),
                                 TRUE) == CSTR_EQUAL;

        if (is_target_file && publish_file_changed(state))
        {
            /*
             * The watcher publishes the observable file change before
             * signalling the edit cancellation path.
             */
            target_file_changed = true;
            break;
        }

        if (notify_information->NextEntryOffset == 0)
            break;

        event_offset += notify_information->NextEntryOffset;
    }
}
} // namespace fsystem::windows::watcher_common::detail
