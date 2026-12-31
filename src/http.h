/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#pragma once

#ifdef _WIN32
#include <winsock2.h>
#include <mswsock.h>
#include <ws2tcpip.h>
#endif
#include <cardio.h>
#include "linux_io.h"
#include <cstdint>
#include <functional>
#include <iosfwd>
#include <memory>
#include <set>
#include <string>
#include <string_view>
#include <span>
#include <utility>
#include <vector>

namespace fasrite {
#ifdef _WIN32
using socket_id=SOCKET;
/// Process-local Windows dispatcher resources.
struct io_engine {
    cardio::io_completion_port port; ///< Stable file and listener handles.
    cardio::cancellation_source stopping; ///< Cancels outstanding accepts and timers.
    std::set<socket_id> sockets; ///< Active client connections on the dispatcher.
    /// @param entries Maximum number of queued and in-flight operations.
    explicit io_engine(unsigned entries):port(entries) {}
};
#else
using socket_id=int;
#endif
using cardio::promise;
using std::string;
using std::string_view;

/// Ordered fields retaining their original casing and duplicates.
using headers = std::vector<std::pair<string, string>>;

/// Convert an ASCII identifier to lowercase without changing non-ASCII bytes.
/// @param value Identifier to convert.
/// @return Converted identifier.
string lower(string_view value);

/// Decode a URL component, rejecting control characters by default.
/// @param text Encoded input.
/// @param filter Allow the additional control characters accepted in Table filters.
/// @return Decoded string.
string decode(string_view text,bool filter=false);

/// Parsed HTTP message head, valid for the duration of the handler.
struct http_request {
    string method;  ///< HTTP verb.
    string target;  ///< Original, escaped request target.
    headers fields; ///< Ordered header fields.
    string peer="127.0.0.1"; ///< Address of the connected client.
    bool encrypted = false; ///< True on an authenticated TLS transport.
    bool oauth = false; ///< Allow basic emulator claim validation.
    bool loose = false; ///< Relax unsupported Blob feature checks.
    bool path_style = false; ///< Resolve accounts from the path only.

    /// Look up the first field ignoring ASCII case.
    /// @param name Lowercase header name.
    /// @return Value or an empty view for a missing field.
    string_view get(string_view name) const;
};

/// A rejected request. The connection is closed if input is still pending.
struct http_error {
    int status;  ///< HTTP error status.
    string code; ///< Service error code.
    string detail{}; ///< Optional service-specific diagnostic.
};

/// Bounded request stream. Read until the empty view marking end of input.
struct body_reader {
    /// Read decoded bytes valid until the next call. Sends 100 Continue on demand.
    std::function<promise<string_view>()> next;
    /// Transfer the last decoded slice to an idle buffer and return its byte offset.
    std::function<size_t(string&)> take{};
    /// Retain the last slice for memory storage, or return null if it needs copying.
    std::function<std::shared_ptr<const string>()> retain{};
};

/// Streaming HTTP response, with connection lifetime managed by the server.
struct response_writer {
    /// Start a response with the given status, content length and extra headers.
    std::function<promise<void>(int, uint64_t, string_view)> begin;
    /// Write bytes. The caller must keep the data alive until completion.
    std::function<promise<void>(string_view)> write;
    static constexpr size_t batch_size=4; ///< Maximum number of pinned slices per send.
    /// Optional gather write. The caller retains all slices until completion.
    std::function<promise<void>(std::span<const string_view>)> gather{};
    /// Optional combined header/body send for a ready-to-send payload.
    std::function<promise<void>(int,string_view,string_view)> complete{};
    /// Write a complete response.
    /// @param status HTTP status.
    /// @param body Optional response content.
    /// @param fields CRLF-terminated header lines.
    /// @return Completion of all writes.
    promise<void> reply(int status, string_view body = {}, string_view fields = {}) const;
};

/// Handler invoked once per request on the dispatcher thread.
using handler = std::function<promise<void>(const http_request&, body_reader&, response_writer&)>;

/// Per-listener transport, logging and authentication options.
struct listener_options {
    string host="127.0.0.1"; ///< IPv4 bind address.
    unsigned keep_seconds=5; ///< Advertised idle timeout.
    std::ostream* debug=nullptr; ///< Optional diagnostic output.
    bool access_log=false; ///< Log request lines and response status to stderr.
    string service; ///< Service name for Azurite-compatible CLI diagnostics.
    string cert; ///< PEM certificate chain or PKCS#12 bundle.
    string password; ///< PKCS#12 password. Never included in diagnostics.
    bool loose=false; ///< Enable loose Blob handling.
    bool path_style=false; ///< Disable host-based account selection.
    string key; ///< PEM private key.
    bool oauth = false; ///< Enable the emulator's basic OAuth check over TLS.
};

/// Serve HTTP/1.1 on the configured address.
/// @param io Dispatcher-owned shared ring.
/// @param port Requested TCP port or zero for an ephemeral port.
/// @param handle Handler retained for all accepted connections.
/// @param options Transport configuration.
/// @return A root promise which runs for the lifetime of the server.
promise<void> listen_http(io_engine& io, uint16_t port, handler handle, listener_options options = {});
} // namespace fasrite
