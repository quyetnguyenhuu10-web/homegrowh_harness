#pragma once
// @shared-leaf-reason: Independent platform stream operations require one compile-time
// chunk-capacity contract for the same CMake setting, not per-operation policy.
// @shared-leaf-alternatives: Public sequencing cannot supply a compile-time build
// constant; merging platform IO or private default copies would couple operations
// or duplicate the build-setting/default contract. This unit contains only a constant.

#include <cstddef>

#ifndef FILESYSTEMS_EDIT_STREAM_CHUNK_SIZE
#define FILESYSTEMS_EDIT_STREAM_CHUNK_SIZE 65536
#endif

namespace fsystem::config
{
inline constexpr std::size_t edit_stream_chunk_capacity =
    static_cast<std::size_t>(FILESYSTEMS_EDIT_STREAM_CHUNK_SIZE);
}
