#include "serialized_estimate.h"

#include <nlohmann/json.hpp>
#include <cstdint>
#include <string>
#include <string_view>

namespace model_protocol::context_usage::detail
{
    namespace
    {
        // Approximate vision cost, not the number of tokens in its Base64
        // transport encoding. This is a conservative image budget used by
        // Codex-style context estimation; actual provider usage remains
        // authoritative after the request.
        constexpr std::uint64_t image_tokens = 1844;

        struct Images
        {
            std::uint64_t encoded_characters = 0;
            std::uint64_t count = 0;
        };

        bool starts_with(std::string_view value, std::string_view prefix)
        {
            return value.size() >= prefix.size()
                && value.substr(0, prefix.size()) == prefix;
        }

        void inspect_images(const nlohmann::json& value, Images& images)
        {
            if (value.is_array())
            {
                for (const auto& entry : value)
                    inspect_images(entry, images);
                return;
            }
            if (!value.is_object()) return;

            const auto type = value.find("type");
            const bool input_image = type != value.end() && type->is_string()
                && *type == "input_image";
            if (input_image)
            {
                const auto url = value.find("image_url");
                if (url != value.end() && url->is_string())
                {
                    const std::string_view text = url->get_ref<const std::string&>();
                    if (starts_with(text, "data:image/"))
                    {
                        const auto marker = text.find(";base64,");
                        if (marker != std::string_view::npos)
                        {
                            images.encoded_characters += text.size() - marker - 8;
                            ++images.count;
                        }
                    }
                    else if (starts_with(text, "https://") || starts_with(text, "http://"))
                        ++images.count;
                }
            }

            // Pre-provider history can also carry a tool-owned image snapshot
            // in its earlier image_asset representation. Only an explicitly
            // typed image is exempt from textual Base64 accounting.
            const auto kind = value.find("kind");
            if (kind != value.end() && kind->is_string() && *kind == "image_asset")
            {
                const auto encoded = value.find("data_base64");
                if (encoded != value.end() && encoded->is_string())
                {
                    images.encoded_characters += encoded->get_ref<const std::string&>().size();
                    ++images.count;
                }
            }

            for (const auto& [key, child] : value.items())
            {
                if (key == "image_url" && input_image) continue;
                inspect_images(child, images);
            }
        }
    }

    std::uint64_t serialized_estimate(const nlohmann::json& value)
    {
        Images images;
        inspect_images(value, images);
        std::uint64_t characters = 0;
        for (const unsigned char byte : value.dump())
        {
            if ((byte & 0xC0u) != 0x80u)
                ++characters;
        }
        // Preserve the original characters/4 estimate for every text field,
        // while substituting a bounded vision estimate for each image.
        return (characters - images.encoded_characters) / 4
            + images.count * image_tokens;
    }
}
