#pragma once
#include <message_hub/message_hub.h>

// @shared-leaf-reason: Windows/Linux transport leaves and independent queue leaves require one stable
// six-field native Error constructor at their original failure sites.
// @shared-leaf-alternatives: Public-only conversion would defer native error capture; duplicating this
// contract across leaves risks divergent operation/data/causes fields.
namespace message_hub::detail
{
Error failure(std::string operation, std::string type, std::string message, std::vector<DataValue> data = {},
              std::vector<Error> causes = {});
Error system_failure(std::string operation, std::string api, std::int64_t code);
} // namespace message_hub::detail
