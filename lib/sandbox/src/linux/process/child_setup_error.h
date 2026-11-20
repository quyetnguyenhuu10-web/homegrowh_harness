#pragma once
#include <sandbox>
#include "setup_error.shared_leaf.h"
#include "../../access/permission.shared_leaf.h"
namespace sandbox::detail::process::linux
{
Error child_setup_error(const child_error_packet& packet, const process_request& request,
                        const process_config& selected);
}
