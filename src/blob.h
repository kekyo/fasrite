#pragma once
#include "azure.h"
#include <variant>

namespace fasrite {
/// Check whether a string has no non-whitespace characters.
/// @param value Header or parameter text.
/// @return True for an absent or blank value.
bool blank(string_view value);

/// Parse a timestamp, preserving typed dates and ignoring unrelated input.
/// @param value UTC text, epoch milliseconds or a non-date.
/// @return Milliseconds since the Unix epoch on success.
std::optional<int64_t> blob_date(const std::variant<std::monostate,string,int64_t>& value);

/// Validate a Blob version or snapshot timestamp, including its fractional precision.
/// @param version Timestamp text.
/// @return True for a valid seven-digit UTC timestamp.
bool valid_version(const string& version);

/// Compute and verify the transactional digests of an already buffered body.
/// @param req Optional digest headers.
/// @param chunks Ordered input fragments.
/// @return Base64 MD5 and CRC64 values.
std::pair<string,string> blob_checksums(const http_request& req,const std::vector<string>& chunks);
} // namespace fasrite
