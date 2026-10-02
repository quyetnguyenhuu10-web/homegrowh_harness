set(HH_NPM_ARGS ci)
include("${CMAKE_CURRENT_LIST_DIR}/run_npm.cmake")

set(HH_NODE_TYPES "${HH_TOOLS_DIR}/node_modules/@types/node/index.d.ts")
set(HH_TYPESCRIPT_CLI "${HH_TOOLS_DIR}/node_modules/typescript/bin/tsc")
if(NOT EXISTS "${HH_NODE_TYPES}")
    message(FATAL_ERROR "npm ci completed without @types/node: ${HH_NODE_TYPES}")
endif()
if(NOT EXISTS "${HH_TYPESCRIPT_CLI}")
    message(FATAL_ERROR "npm ci completed without TypeScript CLI: ${HH_TYPESCRIPT_CLI}")
endif()

file(TOUCH "${HH_TOOLS_DIR}/node_modules/.hh-npm-ci.stamp")
