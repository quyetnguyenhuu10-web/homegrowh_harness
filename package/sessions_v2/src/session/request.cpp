#include "request.h"
#include <utility>

namespace sessions_v2
{
    RequestStage::RequestStage(
        std::uint64_t generation,
        std::uint64_t token,
        bool compact,
        std::uint64_t context_usage,
        std::uint64_t context_limit,
        std::string model,
        sessions_v2::TransportProvider selected_provider) noexcept
        : generation_(generation),
          token_(token),
          compact_(compact),
          context_usage_(context_usage),
          context_limit_(context_limit),
          model_(std::move(model)),
          selected_provider_(selected_provider)
    {
    }

    bool RequestStage::compact() const noexcept
    {
        return compact_;
    }

    std::uint64_t RequestStage::context_usage() const noexcept
    {
        return context_usage_;
    }

    std::uint64_t RequestStage::context_limit() const noexcept
    {
        return context_limit_;
    }

    const std::string& RequestStage::model() const noexcept
    {
        return model_;
    }

    sessions_v2::TransportProvider RequestStage::selected_provider() const noexcept
    {
        return selected_provider_;
    }

}
