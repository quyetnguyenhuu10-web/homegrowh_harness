#pragma once

// @shared-leaf-reason: Distinct Hub Public receive, dispatch and delivery support groups require one address
// registry and in-flight work state with a single mutex and worker-owner lifetime.
// @shared-leaf-alternatives: Splitting or mirroring this state across support implementations would corrupt
// acknowledgements and worker ownership; importing another support's private state violates isolation.
#include <message_hub/message_hub.h>
#include <condition_variable>
#include <deque>
#include <mutex>
#include <thread>
#include <unordered_map>
#include <vector>
#include <atomic>

namespace message_hub::detail
{
struct Transport;
using Clock = std::chrono::steady_clock;

struct Pending
{
    std::string id;
    std::string address;
    std::string reply_address;
    Bytes payload;
    std::shared_ptr<Transport> target;
    std::size_t worker = 0;
    bool sent = false;
    bool ack_received_before_send_completion = false;
    Clock::time_point deadline = Clock::time_point::max();
};
struct Receipt
{
    std::shared_ptr<Transport> target;
    std::string address;
    std::string id;
    std::string status;
};
struct Registration
{
    std::string address;
    std::string handle;
    std::shared_ptr<Transport> owner;
    std::size_t worker = 0;
    std::deque<std::shared_ptr<Pending>> queued;
    bool scheduled = false;
};
struct WorkerSlot
{
    std::condition_variable ready_cv;
    std::deque<std::string> ready;
    std::thread thread;
};
struct HubState
{
    explicit HubState(Config options) : config(std::move(options)) {}
    Config config;
    std::mutex mutex;
    std::unordered_map<std::string, Registration> addresses;
    std::unordered_map<std::string, std::shared_ptr<Pending>> inflight;
    std::vector<std::unique_ptr<WorkerSlot>> workers;
    std::atomic<bool> running{false};
    std::uint64_t next_handle = 1;
    std::uint64_t next_message = 1;
};
} // namespace message_hub::detail
