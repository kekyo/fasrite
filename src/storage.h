#pragma once
#include "http.h"
#include <map>
#include <memory>
#include <unordered_map>

namespace fasrite {
/// Metadata and query-string values indexed by name.
using properties = std::map<string, string, std::less<>>;

/// One immutable slice of a payload.
struct extent {
    std::shared_ptr<const string> memory; ///< Shared backing bytes in memory mode.
    uint64_t offset; ///< First byte within the backing store.
    uint64_t size;   ///< Number of referenced bytes.
};

/// A storage record. Copies pin their payloads across asynchronous reads.
struct record {
    properties fields; ///< Persisted service properties.
    std::vector<extent> chunks; ///< Payload in logical order.
    uint64_t size = 0; ///< Logical byte length.
};

/// Service-local index. Prefixes separate containers, objects and staged blocks.
struct storage {
    std::map<string, record, std::less<>> rows; ///< Ordered record index.
};

/// Configure the Blob handler.
/// @param store Shared backing store for all connections.
/// @return Request handler for the Blob listener.
handler blob_service(storage& store);
} // namespace fasrite
