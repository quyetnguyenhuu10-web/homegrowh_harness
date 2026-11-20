#include "registry.h"
#include "../error/error.shared_leaf.h"

#include <utility>

namespace event_port::detail
{
RegistrationState::RegistrationState(std::string&& package_value,
                                     std::deque<std::pair<std::string, std::string>>&& references_value)
    : package(std::move(package_value)), references(std::move(references_value))
{
}

Result<void> Registry::add(const std::shared_ptr<RegistrationState>& state)
{
    return guard<void>("add_registration",
                       [&]() -> Result<void>
                       {
                           std::lock_guard lock(mutex_);
                           registrations_.emplace_back(state);
                           return Result<void>::success();
                       });
}

Result<std::deque<std::shared_ptr<RegistrationState>>> Registry::snapshot()
{
    return guard<std::deque<std::shared_ptr<RegistrationState>>>(
        "snapshot_registrations",
        [&]() -> Result<std::deque<std::shared_ptr<RegistrationState>>>
        {
            std::deque<std::shared_ptr<RegistrationState>> registrations;
            std::lock_guard lock(mutex_);
            auto current = registrations_.begin();
            while (current != registrations_.end())
            {
                if (std::shared_ptr<RegistrationState> state = current->lock())
                {
                    registrations.emplace_back(std::move(state));
                    ++current;
                }
                else
                {
                    current = registrations_.erase(current);
                }
            }
            return Result<std::deque<std::shared_ptr<RegistrationState>>>::success(std::move(registrations));
        });
}

Result<std::reference_wrapper<Registry>> registry()
{
    return guard<std::reference_wrapper<Registry>>(
        "registry",
        []() -> Result<std::reference_wrapper<Registry>>
        {
            static Registry instance;
            return Result<std::reference_wrapper<Registry>>::success(std::ref(instance));
        });
}
} // namespace event_port::detail
