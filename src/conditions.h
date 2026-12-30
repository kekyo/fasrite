/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#pragma once
#include "http.h"
#include <optional>

namespace fasrite {
/// Conditional request fields. Dates have HTTP precision (whole Unix seconds).
struct conditions_spec {
    std::vector<string> match; ///< If-Match alternatives.
    std::vector<string> exclude; ///< If-None-Match alternatives.
    std::optional<int64_t> modified; ///< If-Modified-Since.
    std::optional<int64_t> unmodified; ///< If-Unmodified-Since.
};
/// Committed resource presented to the conditional validator.
struct condition_resource {
    string tag; ///< Unquoted ETag.
    int64_t modified; ///< Last modification in seconds since the epoch.
};
/// Remove paired quotes from a single tag.
/// @param tag A wire-format ETag.
/// @return Normalized tag.
string unquote_tag(string_view tag);
/// Parse a comma-separated ETag header.
/// @param field Literal header or an empty view for a missing header.
/// @return Normalized tags retaining order.
std::vector<string> condition_tags(string_view field);
/// Normalize a stored resource.
/// @param committed Whether a committed resource exists.
/// @param tag Original ETag.
/// @param seconds Last modification time.
/// @return Resource or no value.
std::optional<condition_resource> resource_state(bool committed,string_view tag,int64_t seconds);
/// Apply read or write preconditions; the operation handles missing-resource and creation conflicts.
/// @param spec Normalized headers.
/// @param resource Target resource if present.
/// @param read Whether the operation reads data.
/// @throws http_error When header combinations or conditions fail.
void validate_conditions(const conditions_spec& spec,const std::optional<condition_resource>& resource,bool read);
/// Look up the service's conditional error text.
/// @param code Service error identifier.
/// @return Empty view for errors outside this validator.
string_view condition_message(string_view code);
} // namespace fasrite
