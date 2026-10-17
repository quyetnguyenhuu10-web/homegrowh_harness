#pragma once

#include "../error/schema.h"

#include <condition_variable>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <utility>

namespace event_port::detail
{
    // Registration owns this record; Registry keeps only weak references.
    // Routing filters are immutable. Mailbox fields share the same mutex.
    struct RegistrationState
    {
        RegistrationState(
            std::string&& package_value,
            std::deque<std::pair<std::string, std::string>>&& references_value);

        const std::string package;
        const std::deque<std::pair<std::string, std::string>> references;
        std::mutex mutex;
        std::condition_variable readable;
        std::condition_variable writable;
        std::shared_ptr<const void> pending;
        bool closed = false;
    };

    class Registry
    {
    public:
        Result<void> add(const std::shared_ptr<RegistrationState>& state);
        Result<std::deque<std::shared_ptr<RegistrationState>>> snapshot();

    private:
        std::mutex mutex_;
        std::deque<std::weak_ptr<RegistrationState>> registrations_;
    };

    Result<std::reference_wrapper<Registry>> registry();
}
