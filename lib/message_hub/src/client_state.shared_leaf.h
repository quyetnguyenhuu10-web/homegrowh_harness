#pragma once
#include <message_hub/message_hub.h>
#include "wire_frame.shared_leaf.h"
#include <atomic>
#include <condition_variable>
#include <deque>
#include <mutex>
#include <unordered_map>
namespace message_hub::detail {
struct Transport;
struct ClientState {
    std::shared_ptr<Transport> transport;
    std::mutex mutex;
    std::condition_variable ready;
    std::mutex receive_mutex;
    std::unordered_map<std::string, std::string> handles; // handle -> address
    std::unordered_map<std::string, std::deque<Message>> inbox; // address -> DATA/RECEIPT
    std::unordered_map<std::uint64_t, Frame> results;
    std::optional<Error> read_error;
    std::atomic<bool> running{true};
    std::uint64_t next_request = 1; // guarded by mutex
};
}
