#include "registry.h"

namespace sessions_v2::detail
{
// The owning registry's conversation path is immutable and copied at
// construction; ownership comparison has no terminal launch side effects.
bool TerminalRegistry::owns_conversation_path(const std::filesystem::path& value) const
{
    return conversation_db_path_ == value;
}
} // namespace sessions_v2::detail
