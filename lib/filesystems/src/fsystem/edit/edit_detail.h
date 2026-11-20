#pragma once

#include <fsystem>

#include <cstddef>
#include <cstdint>
#include <limits>
#include <string>
#include <string_view>
#include <vector>

namespace fsystem::detail
{
// Stateful streaming matcher owned and driven by the calling operation.
// No filesystem, watcher or transaction dependency belongs in this leaf.
class chunk_matcher
{
  public:
    static constexpr std::uint64_t no_occurrence = std::numeric_limits<std::uint64_t>::max();

    explicit chunk_matcher(std::string old_data);
    chunk_matcher(const chunk_matcher&) = delete;
    chunk_matcher& operator=(const chunk_matcher&) = delete;

    bool consume(std::uint64_t chunk_offset, std::string_view chunk);
    void finish(std::uint64_t file_size);
    bool invalid() const noexcept;
    bool duplicate() const noexcept;
    EditNote note() const noexcept;
    std::uint64_t first_occurrence() const noexcept;

  private:
    struct checkpoint
    {
        std::uint64_t start;
        std::size_t matched;
    };

    void record(std::uint64_t start) noexcept;

    std::string pattern_;
    std::vector<std::size_t> prefix_function_;
    std::vector<checkpoint> checkpoints_;
    std::uint64_t next_chunk_offset_ = 0;
    std::uint64_t first_occurrence_ = no_occurrence;
    EditNote note_ = EditNote::none;
    bool invalid_ = false;
    bool duplicate_ = false;
};
} // namespace fsystem::detail
