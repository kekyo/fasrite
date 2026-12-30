#pragma once
#include "storage.h"

namespace fasrite {
/// Apply tag updates from the XML body of Set Blob Tags.
/// @param row Pending record.
/// @param body Tags XML.
void set_tags(record& row,const string& body);

/// Apply tags from a URL-encoded x-ms-tags field.
/// @param row Pending record.
/// @param value Encoded tag list.
void inline_tags(record& row,string_view value);

/// Serialize the tags for a single record.
/// @param row Selected blob.
/// @return XML representation.
string tags_xml(const record& row);

/// Parse and evaluate the conjunction of tag comparisons.
/// @param row Selected blob.
/// @param condition Azure tag predicate.
/// @return True if the tags satisfy the condition.
bool tags_match(const record& row,string_view condition);
} // namespace fasrite
