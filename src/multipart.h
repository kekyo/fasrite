/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#pragma once
#include "http.h"

namespace fasrite {
/// One HTTP operation embedded in a multipart request.
struct part {
    string uri; ///< Original request URI, before extracting the local target.
    string id; ///< MIME content ID.
    http_request request; ///< Parsed HTTP method, path and headers.
    string body; ///< Entity body.
};

/// Extract the request path of a relative or absolute URL.
/// @param uri Embedded HTTP request target.
/// @return Path including query.
string_view batch_target(string_view uri);

/// Read the multipart boundary from a Content-Type header.
/// @param type MIME content type.
/// @return Delimiter including the leading dashes.
string batch_boundary(string_view type);

/// Consume an embedded header block, including the final empty line.
/// @param body Remaining request.
/// @return Ordered header fields.
headers batch_headers(string_view& body);

/// Inspect the first line of a multipart payload.
/// @param text Entire multipart payload.
/// @return CRLF or LF.
string_view batch_newline(string_view text);

/// Parse a batch and validate its boundaries before executing any operations.
/// @param outer Outer HTTP request, including the multipart content type.
/// @param text Multipart body.
/// @return Subrequests in their original order.
std::vector<part> parse_batch(const http_request& outer, string_view text);

/// Format a single HTTP reply inside a batch.
/// @param boundary Multipart boundary.
/// @param id MIME content ID.
/// @param status HTTP status.
/// @param fields Response headers.
/// @param body Response payload.
/// @return MIME part.
string response_part(const string& boundary, const string& id, int status, string_view fields, string_view body);
} // namespace fasrite
