#pragma once

// @shared-leaf-reason: Secure buffer deleters and backend temporary strings require
// the same non-throwing erasure primitive at their actual ownership boundary.
// @shared-leaf-alternatives: Public sequencing cannot wipe a buffer before its last
// use or replace a destructor's erasure. Merging credential storage and buffer
// ownership or private copies would couple unrelated operations or duplicate wiping.
// This primitive owns no credential policy, workflow or error-normalization state.

#include <cstddef>
#include <string>

namespace secrets::detail
{
void secure_zero(void* memory, std::size_t bytes) noexcept;
void wipe_string(std::string& value) noexcept;

class StringWiper final
{
  public:
    explicit StringWiper(std::string& value) noexcept : value_(value) {}
    StringWiper(const StringWiper&) = delete;
    StringWiper& operator=(const StringWiper&) = delete;
    ~StringWiper() noexcept { wipe_string(value_); }

  private:
    std::string& value_;
};
} // namespace secrets::detail
