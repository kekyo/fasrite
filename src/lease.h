/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#pragma once
#include "storage.h"

namespace fasrite {
/// Recalculate lease state from the persisted expiration time.
/// @param row Container or blob under consideration.
void refresh_lease(record& row);

/// Enforce the active lease, if any.
/// @param req Current request.
/// @param row Existing resource.
/// @param directory True for container operations.
/// @param writing True for modifying operations.
void check_lease(const http_request& req, const record& row, bool directory, bool writing);

/// Apply an acquire, release, break, renew or change request to a private record.
/// @param req Lease action and condition headers.
/// @param row Record to stage for commit.
/// @param status Resulting success status.
/// @return Response headers.
string change_lease(const http_request& req, record& row, int& status);
} // namespace fasrite
