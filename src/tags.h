/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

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

/// Reflect an insertion or removal in the current-blob tag index.
/// @param store Owning Blob service.
/// @param key Full storage key.
/// @param row Record added or removed.
/// @param insert True when adding this record.
void index_tags(storage& store,const string& key,const record& row,bool insert);

/// Find current blobs matching a tag query and apply the continuation marker.
/// @param store Service store.
/// @param container Optional container name.
/// @param query Decoded query parameters.
/// @return Filter Blobs response XML.
string find_tags(const storage& store,const string& container,const properties& query);
/// Describe a parsed tag condition for diagnostics.
/// @param text Original condition.
/// @param search True for a tag search rather than a conditional header.
/// @return Parenthesized expression.
string describe_tags(string_view text,bool search);
} // namespace fasrite
