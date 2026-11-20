#pragma once
// @shared-leaf-reason: Public launch owners and independent pipe I/O exchange one move-only FD/pipe
// representation whose last owner closes the descriptor.
// @shared-leaf-alternatives: Merging both launch lifecycles into the I/O leaf would hide orchestration;
// per-operation wrappers would duplicate ownership and close semantics.
#include <unistd.h>
namespace sandbox::detail::process::linux
{
class unique_fd final
{
  public:
    unique_fd() = default;
    explicit unique_fd(int value) noexcept : value_(value) {}
    unique_fd(const unique_fd&) = delete;
    unique_fd& operator=(const unique_fd&) = delete;

    unique_fd(unique_fd&& other) noexcept : value_(other.release()) {}

    unique_fd& operator=(unique_fd&& other) noexcept
    {
        if (this != &other)
            reset(other.release());
        return *this;
    }

    ~unique_fd() { reset(); }

    int get() const noexcept { return value_; }

    int release() noexcept
    {
        const int value = value_;
        value_ = -1;
        return value;
    }

    void reset(int next = -1) noexcept
    {
        if (value_ >= 0)
            close(value_);
        value_ = next;
    }

  private:
    int value_ = -1;
};

struct pipe_pair
{
    unique_fd read;
    unique_fd write;
};
} // namespace sandbox::detail::process::linux
