/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#pragma once
#include "query.h"

namespace fasrite {
/// Generate an entity URI suffix with escaped partition and row keys.
/// @param name Table name.
/// @param e Entity properties.
/// @return Table-relative URI.
string path_of(const string& name,const entity& e);

/// Apply the request's OData projection and annotation policy.
/// @param ctx Request context.
/// @param name Table name.
/// @param data Persistent entity.
/// @param etag Current entity tag.
/// @param list Whether the entity is one element of a query result.
/// @return Selected properties and metadata.
entity present(const context& ctx,const string& name,const entity& data,const string& etag,bool list);

/// Serialize a successful Table batch operation.
/// @param boundary MIME boundary, empty for an unframed operation.
/// @param id Optional content identifier.
/// @param method Operation verb.
/// @param status HTTP status.
/// @param fields Operation headers.
/// @param body Serialized response.
/// @return HTTP response embedded in a MIME part.
string table_part(const string& boundary,const string& id,string_view method,int status,string fields,string_view body);
} // namespace fasrite
