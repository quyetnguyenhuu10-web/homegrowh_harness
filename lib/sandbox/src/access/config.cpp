#include <sandbox>

#include "../error/error_schema.h"
#include "permission_resource.h"

#include <algorithm>
#include <utility>

namespace sandbox
{
    namespace
    {
        const char* filesystem_access_name(filesystem_access access) noexcept
        {
            switch (access)
            {
            case filesystem_access::none:
                return "none";
            case filesystem_access::read_only:
                return "read_only";
            case filesystem_access::read_write:
                return "read_write";
            }
            return "unknown";
        }

        bool same_path(const std::filesystem::path& lhs, const std::filesystem::path& rhs)
        {
#if defined(_WIN32)
            return _wcsicmp(lhs.lexically_normal().c_str(), rhs.lexically_normal().c_str()) == 0;
#else
            return lhs.lexically_normal() == rhs.lexically_normal();
#endif
        }
    }

    config::config(std::filesystem::path path, filesystem_access access)
    {
        auto result = add(std::move(path), access);
        if (result.error)
            error_ = *result.error;
    }

    const std::optional<Error>& config::error() const noexcept
    {
        return error_;
    }

    Result<void> config::use(const registry_result& registration)
    {
        if (error_) return Result<void>::failure(Error(*error_));
        for (auto& item : filesystem_)
        {
            if (registration.registered)
            {
                const auto& registered = *registration.registered;
                if (item.access == registered.access
                    && (same_path(item.path, registered.path)
                        || same_path(item.path, registered.requested_path)))
                {
                    item.resource = registered.resource;
                }
            }
        }
        return Result<void>::success();
    }

    bool config::requests(
        const std::filesystem::path& path,
        filesystem_access access) const
    {
        return std::any_of(filesystem_.begin(), filesystem_.end(), [&](const auto& item)
        {
            return item.access == access && same_path(item.path, path);
        });
    }

    bool config::filesystem_bound() const noexcept
    {
        return std::all_of(filesystem_.begin(), filesystem_.end(), [](const auto& item)
        { return item.resource != nullptr; });
    }

    Result<void> config::add(
        std::filesystem::path path,
        filesystem_access access)
    {
        if (error_)
            return Result<void>::failure(Error(*error_));

        if (access == filesystem_access::none)
            return Result<void>::success();

        if (access != filesystem_access::read_only
            && access != filesystem_access::read_write)
        {
            Error error = detail::make_error(
                "config.add",
                "invalid_argument",
                "sandbox filesystem access is invalid",
                {{"access", static_cast<std::uint32_t>(access)}});
            error_ = error;
            return Result<void>::failure(std::move(error));
        }

        if (path.empty())
        {
            Error error = detail::make_error(
                "config.add",
                "invalid_argument",
                "sandbox filesystem path must not be empty",
                {{{"access", filesystem_access_name(access)}}});
            error_ = error;
            return Result<void>::failure(std::move(error));
        }

        const auto found = std::find_if(
            filesystem_.begin(),
            filesystem_.end(),
            [&](const detail::filesystem_config& item)
            {
                return same_path(item.path, path);
            });

        if (found == filesystem_.end())
        {
            filesystem_.push_back({std::move(path), access});
            return Result<void>::success();
        }

        if (found->access != access)
        {
            Error error = detail::make_error(
                "config.add",
                "invalid_argument",
                "sandbox config cannot activate read and write for the same path",
                {{{"path", detail::error_path_text(path)},
                  {"existing_access", filesystem_access_name(found->access)},
                  {"requested_access", filesystem_access_name(access)}}});
            error_ = error;
            return Result<void>::failure(std::move(error));
        }
        return Result<void>::success();
    }

    Result<void> config::merge(config&& other)
    {
        if (error_) return Result<void>::failure(Error(*error_));
        if (other.error_) return Result<void>::failure(Error(*other.error_));

        for (auto& incoming : other.filesystem_)
        {
            const auto found = std::find_if(
                filesystem_.begin(),
                filesystem_.end(),
                [&](const detail::filesystem_config& item)
                {
                    return same_path(item.path, incoming.path);
                });

            if (found == filesystem_.end())
            {
                filesystem_.push_back(std::move(incoming));
                continue;
            }

            if (found->access != incoming.access)
            {
                Error error = detail::make_error(
                    "config.merge",
                    "invalid_argument",
                    "sandbox config cannot merge conflicting filesystem access",
                    {{{"path", detail::error_path_text(incoming.path)},
                      {"existing_access", filesystem_access_name(found->access)},
                      {"incoming_access", filesystem_access_name(incoming.access)}}});
                error_ = error;
                return Result<void>::failure(std::move(error));
            }

            if (found->resource == nullptr)
                found->resource = std::move(incoming.resource);
        }
        return Result<void>::success();
    }
}
