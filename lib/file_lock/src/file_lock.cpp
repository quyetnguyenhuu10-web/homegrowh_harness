#include <file_lock>

#include "error.h"
#include "native_file.h"

#include <utility>

namespace file_lock
{
    struct LockedFile::Impl
    {
        std::unique_ptr<detail::NativeFile> file;
        std::string original;
        bool dirty = false;
    };

    LockedFile::LockedFile(std::unique_ptr<Impl> impl) noexcept
        : impl_(std::move(impl)) {}

    LockedFile::~LockedFile() noexcept
    {
        // A destructed live lease cannot retain its native handle. Try
        // rollback before NativeFile's own RAII releases the OS handle.
        // An explicit close() reports failures; noexcept destructors cannot.
        if (!impl_ || !impl_->file || !impl_->dirty) return;
        try { (void)restore(); }
        catch (...) { /* Last-resort cleanup must not throw. */ }
    }

    Result<std::unique_ptr<LockedFile>> LockedFile::open(const std::string& path)
    {
        try
        {
            if (path.empty())
                return Result<std::unique_ptr<LockedFile>>::failure(detail::error(
                    "open", "validation_error", "path must be a non-empty UTF-8 string"));

            auto file = detail::NativeFile::open(path);
            if (!file) return Result<std::unique_ptr<LockedFile>>::failure(std::move(*file.error));

            auto original = (*file.value)->read();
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
        return impl_->file->read();
    }

    OperationResult LockedFile::write(std::string_view bytes)
    {
        if (!impl_->file)
            return OperationResult::failure(detail::error("write", "state_error", "File is closed"));
        // A failed write may already have changed some bytes on disk.
        impl_->dirty = true;
        return impl_->file->write(bytes);
    }

    OperationResult LockedFile::restore()
    {
        if (!impl_->file)
            return OperationResult::failure(detail::error("restore", "state_error", "File is closed"));
        auto written = impl_->file->write(impl_->original);
        if (!written)
        {
            return OperationResult::failure(Error{"file_lock", "restore", "dependency_error",
                "Restoring original file bytes failed", {}, {std::move(*written.error)}});
        }
        impl_->dirty = false;
        return OperationResult::success({});
    }

    OperationResult LockedFile::commit()
    {
        if (!impl_->file)
            return OperationResult::failure(detail::error("commit", "state_error", "File is closed"));
        // Re-read the flushed bytes before accepting them. Failure leaves
        // the previous rollback baseline and dirty state unchanged.
        auto current = impl_->file->read();
        if (!current)
        {
            return OperationResult::failure(Error{"file_lock", "commit", "dependency_error",
                "Reading committed file bytes failed", {}, {std::move(*current.error)}});
        }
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
            auto result = restore();
            if (!result)
                return OperationResult::failure(Error{"file_lock", "close", "dependency_error",
                    "Automatic restore failed; native handle is still held",
                    {}, {std::move(*result.error)}});
        }
        auto file = std::move(impl_->file);
        return file->close();
    }
}
