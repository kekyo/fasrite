#pragma once
#include "storage.h"
#include <ctime>

namespace fasrite {
/// Development account used by the official emulator and SDK.
inline constexpr string_view account = "devstoreaccount1";

/// Decode a URL component, rejecting control characters.
/// @param text Encoded input.
/// @return Decoded string.
string decode(string_view text);

/// Encode text for an XML element or attribute.
/// @param value Raw text.
/// @return Escaped XML text.
string xml(string_view value);

/// Collect a bounded control message.
/// @param in Request body.
/// @param limit Maximum decoded bytes.
/// @return Complete message.
promise<string> read_text(body_reader& in, size_t limit = 4 * 1024 * 1024);

/// Format an ISO 8601 UTC timestamp with fractional seconds.
/// @param instant Clock reading to serialize.
/// @return Timestamp in Azure response format.
string iso_date(std::chrono::system_clock::time_point instant = std::chrono::system_clock::now());

/// Encode binary data for HTTP headers.
/// @param bytes Binary data.
/// @return Standard padded Base64.
string base64(string_view bytes);

/// Decode a Base64 continuation header.
/// @param text Encoded bytes.
/// @return Raw bytes.
string unbase64(const string& text);

/// Serialize an OData error.
/// @param error Service failure.
/// @param id Request identifier.
/// @param prefix Optional batch operation index.
/// @return JSON response body.
string table_error(const http_error& error,const string& id,const string& prefix={});

/// Generate a request or message identifier.
/// @return Unique UUID string.
string identifier();

/// Format an HTTP timestamp in GMT.
/// @param time UTC seconds.
/// @return RFC 1123 timestamp.
string http_date(time_t time = std::time(nullptr));

/// Look up a property without inserting missing keys.
/// @param values Property collection.
/// @param name Property name.
/// @return Property value or an empty string.
string get(const properties& values, string_view name);

/// Serialize non-internal response fields.
/// @param row Service record.
/// @return Serialized record fields.
string fields(const record& row);

/// Validate and attach user metadata.
/// @param req Request with metadata headers.
/// @param row Service record.
void set_properties(const http_request& req, record& row);

/// Serialize a metadata element.
/// @param row Service record.
/// @return Serialized record fields.
string metadata_xml(const record& row);

/// Replace user metadata.
/// @param req Request with metadata headers.
/// @param row Service record.
void set_metadata(const http_request& req, record& row);

/// Request routing and common Azure response fields.
struct context {
    const http_request& req; ///< Request being served.
    string raw_path; ///< Escaped path used for authentication.
    string path; ///< Decoded resource, relative to the account.
    properties query; ///< Decoded query parameters.
    string id; ///< Service request identifier.
    string common; ///< Response headers shared by service operations.
    bool secondary = false; ///< Secondary endpoint.
    bool duplicate_signature = false; ///< Reject ambiguous SAS authentication.

    /// Parse a request target.
    /// @param request Parsed message head.
    /// @param service Service whose API version should be reported.
    explicit context(const http_request& request,string_view service="blob");
    /// Verify a Shared Key signature before reading the body.
    /// @param service Target service.
    /// @throws http_error If the account, timestamp or signature is invalid.
    void authenticate(string_view service) const;
};

/// Serve service properties and CORS requests.
/// @param store Service-local storage.
/// @param ctx Request and response fields.
/// @param in Request body.
/// @param out Response stream.
/// @return True if a response was sent.
promise<bool> handle_control(storage& store,context& ctx,body_reader& in,response_writer& out);

/// Run an operation with Azure error serialization and authentication.
/// @param store Service-local storage.
/// @param operation Service function receiving authenticated context and streams.
/// @param service Storage service name.
/// @return Handler for the HTTP listener.
handler azure_service(storage& store,std::function<promise<void>(const context&, body_reader&, response_writer&)> operation,string service="blob");
} // namespace fasrite
