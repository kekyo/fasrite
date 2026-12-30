/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#pragma once
#include "storage.h"
#include <ctime>
#ifdef _WIN32
#include <iomanip>
#include <sstream>
#endif

namespace fasrite {
/// Protocol response for an unexpected service failure.
struct error_response {
    int status; ///< HTTP status code.
    string headers; ///< CRLF-terminated fields.
    string body; ///< Optional error description.
};

/// Convert unexpected Queue errors without exposing diagnostic text.
/// @param method HTTP method.
/// @param id Service-generated request identifier.
/// @param error Unexpected exception.
/// @return Sanitized response.
error_response queue_failure(string_view method,const string& id,const std::exception& error);

/// Parse the emulator OAuth setting without exposing invalid input in diagnostics.
/// @param level Command-line level.
/// @return True for basic authentication. Throws for unknown settings.
bool basic_oauth(string_view level);

/// Canonicalize Blob SAS fields for both signing and request verification.
/// @param account Storage account name.
/// @param path Container and optional Blob path.
/// @param fields Decoded SAS query fields.
/// @param delegated Use a user delegation key.
/// @return Canonical bytes for signing.
string blob_sas_message(string_view account,string_view path,const properties& fields,bool delegated);

/// Sign a canonical storage request.
/// @param text Canonical bytes.
/// @param key Binary signing key.
/// @return Base64 signature.
string signature(string_view text,string_view key);
#ifdef _WIN32
/// Convert epoch seconds to UTC using the Windows runtime.
/// @param stamp Epoch time.
/// @param out Broken-down UTC output.
inline void gmtime_r(const time_t* stamp,std::tm* out) { gmtime_s(out,stamp); }
/// Convert a UTC time to epoch seconds.
/// @param value Broken-down time.
/// @return Unix time.
inline time_t timegm(std::tm* value) {return _mkgmtime(value);}
/// Parse a UTC date, preserving its unconsumed suffix.
/// @param input Date string.
/// @param format Date format.
/// @param out Parsed fields.
/// @return Suffix or null for a malformed input.
inline const char* strptime(const char* input,const char* format,std::tm* out) {
    std::istringstream stream(input);
    stream.imbue(std::locale::classic());
    stream>>std::get_time(out,format);
    if (stream.fail()) return nullptr;
    return input+(stream.eof()?std::char_traits<char>::length(input):static_cast<size_t>(stream.tellg()));
}
#endif
/// Development account used by the official emulator and SDK.
inline constexpr string_view default_account = "devstoreaccount1";

/// Read and validate the configured emulator accounts once on startup.
/// @return Account names and their binary signing keys.
const std::map<string,std::vector<string>>& accounts();

/// Identify the account selected by the host or path, including secondary endpoints.
/// @param req Request received on a loopback listener.
/// @return Account name without the secondary suffix.
string request_account(const http_request& req);

/// Decode a Blob account configuration document.
/// @param json Serialized account model.
/// @param owner Account for error diagnostics.
/// @return Whether changes preserve previous versions.
bool versioning_enabled(const string& json,string_view owner=default_account);

/// Normalized account names and their Blob versioning settings.
using account_flags=std::map<string,bool,std::less<>>;

/// Account settings selected at startup and any files to refresh on requests.
struct account_options {
    account_flags versions; ///< Explicit choices by normalized name.
    properties files; ///< Optional configuration paths.
};

/// Per-workspace account model. Only initialization can publish settings.
struct account_store {
    string path; ///< Workspace file, retained for diagnostics in either mode.
    bool memory; ///< Do not read or publish a file.
    account_flags supplied; ///< Normalized startup overrides.
    std::optional<account_flags> active; ///< Snapshot visible until close.

    /// Read the persisted settings without modifying this store.
    /// @param reader File I/O provider.
    /// @return Saved account flags.
    promise<account_flags> persisted(storage& reader) const;
    /// Load, merge and atomically publish changed settings.
    /// @param reader File I/O provider.
    /// @return True on successful initialization.
    promise<bool> open(storage& reader);
    /// Release the active snapshot.
    void close() { active.reset(); }
    /// Remove a closed store's persisted settings.
    void clean();
    /// Check for an active snapshot.
    bool initialized() const { return active.has_value(); }
    /// Check whether any account has versioning enabled.
    /// @param configured Inspect startup flags alone.
    bool any_enabled(bool configured) const;
    /// Look up an account, matching its name case-insensitively.
    /// @param name Account name.
    /// @return No value for unknown accounts.
    std::optional<bool> versioning(string_view name) const;
};

/// Parse inline or file-backed account flags using the server's async file reader.
/// @param store Storage providing the I/O engine.
/// @param paths Comma-separated paths with optional account prefixes.
/// @param documents Inline JSON documents with optional account prefixes.
/// @return Validated startup options.
promise<account_options> parse_accounts(storage& store,string paths,string documents);

/// Resolve the command line and AZURITE_SKIP_API_VERSION_CHECK.
/// @param cli Explicit command-line switch.
/// @param env Environment variable, or empty when absent.
/// @return Whether to skip version validation.
bool skip_version_check(bool cli,string_view env);

/// Validate the argument of an explicit OAuth switch.
/// @param level Requested OAuth level.
/// @return Whether basic OAuth is enabled.
bool startup_oauth(string_view level);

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

/// Store validated access policies and replace any earlier identifiers.
/// @param row Queue, container or table.
/// @param body SignedIdentifiers XML.
/// @param allowed Service-specific permission alphabet.
void set_acl(record& row,const string& body,string_view allowed);

/// Request routing and common Azure response fields.
struct context {
    const http_request& req; ///< Request being served.
    string account; ///< Selected storage account.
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
    /// @param store Service store for access policy lookup.
    void authenticate(string_view service,const storage& store) const;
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
