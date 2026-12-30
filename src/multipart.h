#pragma once
#include "http.h"

namespace fasrite {
/// One HTTP operation embedded in a multipart request.
struct part {
    string id; ///< MIME content ID.
    http_request request; ///< Parsed HTTP method, path and headers.
    string body; ///< Entity body.
};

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
