// Physical Hub/daemon fixture. Never uses or terminates application processes.
#include <tool/terminal/daemon_scope.shared_leaf.h>
#include <message_hub/message_hub.h>
#include <nlohmann/json.hpp>
#include <Windows.h>
#include <iostream>
#include <string>
#include <thread>
#include <stdexcept>
#include <exception>

using json = nlohmann::json;
template<class T> T require(message_hub::Result<T> result)
{
    if (!result.ok()) throw std::runtime_error(result.error->operation + ": " + result.error->message);
    return std::move(*result.value);
}
int main(int argc, char** argv)
{
    try
    {
        if (argc == 5 && std::string(argv[1]) == "scope")
        {
            std::cout << terminal_daemon_scope::endpoint(argv[2], argv[3], argv[4]) << std::endl;
            return 0;
        }
        if (argc == 4 && std::string(argv[1]) == "hub")
        {
            message_hub::Config config;
            config.endpoint = argv[2];
            config.workers = 3;
            message_hub::Server server(config);
            require(server.start());
            auto inbox = require(message_hub::Client::connect(config.endpoint));
            const auto handle = require(inbox->register_address(argv[3]));
            json frames = json::array();
            std::exception_ptr reader_failure;
            std::thread reader([&] {
                try {
                    for (;;) {
                        const auto frame = inbox->receive(handle);
                        if (!frame.ok()) break;
                        if (frame.value->kind == message_hub::MessageKind::data) {
                            frames.push_back(json::parse(frame.value->payload));
                            if (frames.back().value("kind", "") == "completed")
                                std::cout << "completed" << std::endl;
                        }
                    }
                } catch (...) { reader_failure = std::current_exception(); }
            });
            std::cout << "ready" << std::endl;
            std::string input;
            std::getline(std::cin, input); // Parent EOF is the only graceful exit signal.
            inbox->close();
            reader.join();
            if (reader_failure) std::rethrow_exception(reader_failure);
            std::cout << frames.dump() << std::endl;
            return 0;
        }
        if (argc != 9) return 2;
        const std::string daemon = argv[1], owner = argv[2], operation = argv[8];
        auto connection = require(message_hub::Client::connect(R"(\\.\pipe\)" + daemon));
        const auto request_id = "owner-probe-" + std::to_string(GetCurrentProcessId());
        const auto reply_address = "terminal." + owner + ".reply." + request_id;
        const auto handle = require(connection->register_address(reply_address));
        json plan{{"operation", operation}};
        if (operation == "terminal_run")
        {
            plan.update({{"executable", "cmd.exe"}, {"working_directory", argv[3]},
                {"arguments", json::array()}, {"shell", "cmd"}, {"pty", false},
                {"columns", 80}, {"rows", 24},
                {"commands", json::array({"echo OWNER_LIFETIME_TEST"})}});
        }
        json request{{"version", 1}, {"owner_id", owner}, {"conversation_id", owner},
            {"workspace", argv[3]}, {"runtime_path", argv[4]},
            {"conversation_db_path", argv[5]}, {"terminal_delta_endpoint", argv[6]},
            {"terminal_delta_address", argv[7]}, {"network", "none"},
            {"host_loopback", false}, {"timeout_ms", 10000}, {"plan", plan},
            {"request_id", request_id}, {"reply_address", reply_address}};
        require(connection->send("terminal." + owner + ".commands", json::to_cbor(request), reply_address));
        for (;;)
        {
            const auto response = require(connection->receive(handle, 15000));
            if (response.kind != message_hub::MessageKind::data) continue;
            const auto packet = json::from_cbor(response.payload);
            if (packet.at("request_id") != request_id) throw std::runtime_error("Wrong request identity");
            std::cout << packet.dump() << std::endl;
            return 0;
        }
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
