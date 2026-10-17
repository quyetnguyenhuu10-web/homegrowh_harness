#include <file_lock>

#include "error.shared_leaf.h"
#include "locked_file.rollback.support_public.h"

#if defined(_WIN32)
#include "windows/native_open.h"
#include "windows/native_read.h"
#include "windows/native_write.h"
#include "windows/native_close.h"
#else
#include "linux/native_open.h"
#include "linux/native_read.h"
#include "linux/native_write.h"
#include "linux/native_close.h"
#endif

#include <utility>

namespace file_lock
{
    struct LockedFile::Impl
    {
        std::unique_ptr<detail::NativeHandle> file;
        std::string original;
        bool dirty = false;
    };

    LockedFile::LockedFile(std::unique_ptr<Impl> impl) noexcept
        : impl_(std::move(impl)) {}

    LockedFile::~LockedFile() noexcept
    {
        // Restore before NativeHandle's RAII releases the OS handle.
        // Explicit close() can report errors; a destructor cannot.
        if (!impl_ || !impl_->file || !impl_->dirty) return;
        try { (void)detail::rollback(*impl_->file, impl_->original, impl_->dirty); }
        catch (...) { /* Last-resort cleanup must not throw. */ }
    }

    Result<std::unique_ptr<LockedFile>> LockedFile::open(const std::string& path)
    {
        try
        {
            if (path.empty())
                return Result<std::unique_ptr<LockedFile>>::failure(detail::error(
                    "open", "validation_error", "path must be a non-empty UTF-8 string"));

            auto file = detail::native_open(path);
            if (!file) return Result<std::unique_ptr<LockedFile>>::failure(std::move(*file.error));

            auto original = detail::native_read(**file.value);
            if (!original)
                return Result<std::unique_ptr<LockedFile>>::failure(std::move(*original.error));

            auto impl = std::make_unique<Impl>();
            impl->file = std::move(*file.value);
            impl->original = std::move(*original.value);
            return Result<std::unique_ptr<LockedFile>>::success(
                std::unique_ptr<LockedFile>(new LockedFile(std::move(impl))));
        }
        catch (const std::exception& ex)
        {
            return Result<std::unique_ptr<LockedFile>>::failure(detail::exception_error("open", ex));
        }
    }

    Result<std::string> LockedFile::read()
    {
        if (!impl_->file)
            return Result<std::string>::failure(detail::error("read", "state_error", "File is closed"));
        return detail::native_read(*impl_->file);
    }

    OperationResult LockedFile::write(std::string_view bytes)
    {
        if (!impl_->file)
            return OperationResult::failure(detail::error("write", "state_error", "File is closed"));
        // Even a failed write may already have changed bytes.
        impl_->dirty = true;
        return detail::native_write(*impl_->file, bytes);
    }

    OperationResult LockedFile::restore()
    {
        if (!impl_->file)
            return OperationResult::failure(detail::error("restore", "state_error", "File is closed"));
        return detail::rollback(*impl_->file, impl_->original, impl_->dirty);
    }

    OperationResult LockedFile::commit()
    {
        if (!impl_->file)
            return OperationResult::failure(detail::error("commit", "state_error", "File is closed"));
        // Accept only the flushed file bytes. Failed read preserves the old baseline.
        auto current = detail::native_read(*impl_->file);
        if (!current)
            return OperationResult::failure(Error{"file_lock", "commit", "dependency_error",
                "Reading committed file bytes failed", {}, {std::move(*current.error)}});
        impl_->original = std::move(*current.value);
        impl_->dirty = false;
        return OperationResult::success({});
    }

    OperationResult LockedFile::close()
    {
        if (!impl_->file)
            return OperationResult::failure(detail::error("close", "state_error", "File is closed"));
        if (impl_->dirty)
        {
            auto result = detail::rollback(*impl_->file, impl_->original, impl_->dirty);
            if (!result)
                return OperationResult::failure(Error{"file_lock", "close", "dependency_error",
                    "Automatic restore failed; native handle is still held",
                    {}, {std::move(*result.error)}});
        }
        auto file = std::move(impl_->file);
        return detail::native_close(*file);
    }
}
