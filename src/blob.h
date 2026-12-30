/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#pragma once
#include "azure.h"
#include <variant>

namespace fasrite {
/// Encode a page's starting offset in numeric order in a property map.
/// @param start Logical byte position.
/// @return Private metadata key.
string page_key(uint64_t start);

/// Select overlapping entries from disjoint ordered page ranges.
/// @param ranges Properties containing page starts and exclusive ends.
/// @param start First byte to update.
/// @param limit Exclusive end of the update.
/// @return Half-open iterator range, empty at the insertion point in a gap.
std::pair<properties::const_iterator,properties::const_iterator>
affected_pages(const properties& ranges,uint64_t start,uint64_t limit);

/// Validate the body length of a Create Append Blob or Append Block request.
/// @param length Request body size.
/// @param create True for creation.
/// @param loose Allow a non-empty creation request in loose mode.
void validate_append_length(uint64_t length,bool create,bool loose);

/// Select a range of immutable extents without copying the content.
/// @param row Source record.
/// @param start Logical offset.
/// @param size Byte count.
/// @return Pinned slices in logical order.
extent_list slice(const record& row,uint64_t start,uint64_t size);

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
