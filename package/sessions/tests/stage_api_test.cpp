#include <session>

#include <type_traits>

int main()
{
    static_assert(!std::is_copy_constructible_v<sessions::Session>);
    static_assert(std::is_move_constructible_v<sessions::Session>);
    static_assert(!std::is_copy_constructible_v<sessions::RequestStage>);

    [[maybe_unused]] auto* register_api = &sessions::register_session;
    [[maybe_unused]] auto* close_api = &sessions::close_session;
    [[maybe_unused]] auto* cancel_api = &sessions::cancel_session;
    [[maybe_unused]] auto* declare_request_api = &sessions::declare_request;
    [[maybe_unused]] auto* start_request_api = &sessions::start_request;
    [[maybe_unused]] auto* request_status_api = &sessions::request_status;
    [[maybe_unused]] auto* wait_request_api = &sessions::wait_request;
    [[maybe_unused]] auto* approve_tool_api = &sessions::approve_tool;
    [[maybe_unused]] auto* complete_request_api = &sessions::complete_request;

    sessions::SessionConfig config;
    config.tool_result_timeout_ms = -1;
    config.session_timeout_ms = -1;

    return 0;
}
