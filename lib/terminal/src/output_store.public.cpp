#include <terminal>

#include "output_buffer.shared_leaf.h"

namespace terminal
{
    struct output_store::state
    {
        detail::output_buffer buffer;
    };

    output_store::output_store() : state_(std::make_unique<state>()) {}
    output_store::~output_store() = default;

    void output_store::append(std::string_view bytes)
    {
        state_->buffer.append(bytes);
    }

    void output_store::finish()
    {
        state_->buffer.finish();
    }

    nlohmann::json output_store::read(std::uint64_t cursor, std::size_t limit) const
    {
        return state_->buffer.read(cursor, limit);
    }
}
