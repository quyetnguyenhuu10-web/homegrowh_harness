#pragma once

#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <vector>

#include <nlohmann/json.hpp>
#include "output_buffer.shared_leaf.h"

namespace terminal
{
    struct launch
    {
        std::filesystem::path executable;
        std::vector<std::string> arguments;
        std::filesystem::path workdir;
        int columns = 120;
        int rows = 30;
    };

    class pty final
    {
    public:
        struct impl;
        explicit pty(std::unique_ptr<impl> owner);
        ~pty();
        pty(const pty&) = delete;
        pty& operator=(const pty&) = delete;

        [[nodiscard]] static std::unique_ptr<pty> open(const launch& config);
        void write(std::string_view bytes);
        void resize(int columns, int rows);
        void send_ctrl_c();
        void kill();
        [[nodiscard]] nlohmann::json status() const;
        [[nodiscard]] nlohmann::json read(std::uint64_t cursor, std::size_t limit) const;
        void close();

    private:
        std::unique_ptr<impl> impl_;
        detail::output_buffer output_;
    };
}
