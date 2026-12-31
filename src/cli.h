/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#pragma once
#include "storage.h"
#include <array>

namespace fasrite {
/// Validated startup settings shared by the service listeners.
struct command_line {
    uint16_t port=10000;
    std::array<uint16_t,3> ports{10000,10001,10002};
    bool specified_port=false,per_service=false,benchmark=false,versioning=false;
    durability persistence=durability::periodic; ///< Policy for all file-backed accounts.
    bool skip_check=false,memory=false,silent=false;
    size_t buffers=2;
    uint64_t extent_limit=0;
#ifndef _WIN32
    unsigned hash_workers=2;
#endif
    string location,service,config,documents,account_path,debug;
    std::array<string,3> hosts{"127.0.0.1","127.0.0.1","127.0.0.1"};
    std::array<unsigned,3> timeouts{5,5,5};
    listener_options options;

    /// Parse and validate all arguments before opening files or sockets.
    /// @param argc Argument count including the command name.
    /// @param argv Process arguments.
    /// @return False after displaying help or version information.
    bool parse(int argc,char** argv);
};
} // namespace fasrite
