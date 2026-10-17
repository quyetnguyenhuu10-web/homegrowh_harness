#include "main.h"
#include "../runtime_argv.h"

// Original standalone entrypoints are linked as renamed object targets.
int homegrowth_message_hub_server_entry(int argc, char** argv);
int homegrowth_message_hub_client_entry(int argc, char** argv);

namespace homegrowth {
int message_hub_server_main(int argc, wchar_t** argv) {
    return runtime_argv(argc, argv, "message_hub_server_arguments")
        .invoke(homegrowth_message_hub_server_entry);
}

int message_hub_client_main(int argc, wchar_t** argv) {
    return runtime_argv(argc, argv, "message_hub_client_arguments")
        .invoke(homegrowth_message_hub_client_entry);
}
}
