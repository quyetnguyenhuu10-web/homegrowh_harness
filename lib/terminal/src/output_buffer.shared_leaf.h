#pragma once

#include <nlohmann/json.hpp>

#include <cstddef>
#include <cstdint>
#include <mutex>
#include <string>
#include <string_view>

namespace terminal::detail
{
    // Shared stable byte buffer primitive. Used by the public output_store and
    // directly by the PTY reader, without a leaf calling a public API.
    class output_buffer final
    {
    public:
        void append(std::string_view bytes);
        void finish();
        [[nodiscard]] nlohmann::json read(std::uint64_t cursor, std::size_t limit) const;

    private:
        static constexpr std::size_t capacity = 4 * 1024 * 1024;
        mutable std::mutex mutex_;
        std::string bytes_;
        std::uint64_t base_ = 0;
        bool finished_ = false;
    };
}
