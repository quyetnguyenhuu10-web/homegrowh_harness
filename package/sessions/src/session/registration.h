#pragma once

#include <session>
#include <event_port>

namespace sessions::detail
{
    void require_registration(const sandbox::registry_result& result);
    inline event_port::References session_references(const std::optional<std::uint64_t>& session_id)
    {
        event_port::References references;
        if (session_id) references.emplace_back(std::string("session_id"), std::to_string(*session_id));
        return references;
    }
}
