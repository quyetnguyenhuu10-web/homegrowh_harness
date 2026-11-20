cmake_minimum_required(VERSION 3.25)
# Script mode: exercise explicit repository output without configuring/building
# targets, installing Node or touching the user's installed application.
get_filename_component(REPO "${CMAKE_CURRENT_LIST_DIR}/../.." ABSOLUTE)
set(HH_USE_REPOSITORY_EXECUTABLE_DIR ON CACHE BOOL "" FORCE)
set(HH_EXECUTABLE_DIR "${CMAKE_CURRENT_BINARY_DIR}/not-the-repository/bin" CACHE PATH "" FORCE)
include("${REPO}/cmake/dependencies.cmake")
if(NOT HH_EXECUTABLE_DIR STREQUAL "${REPO}/executable")
    message(FATAL_ERROR "Explicit repository build option was migrated to the installed app: ${HH_EXECUTABLE_DIR}")
endif()
message(STATUS "PASS: explicit repository executable/ destination wins over legacy migration")
