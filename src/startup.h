/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#pragma once
#include "http.h"

namespace fasrite {

/// Finish a startup operation before accepting requests. Observe validation
/// failures inside the coroutine before park() reports unhandled exceptions.
/// @param host Dispatcher on the startup thread.
/// @param operation Asynchronous initialization.
/// @return The completed result, rethrowing the original failure on this thread.
template<class T>
T initialize(auto& host,promise<T> operation) {
    std::exception_ptr error;
    std::optional<T> value;
    auto wait=[&]()->promise<void> {
        try { value.emplace(co_await operation); }
        catch (...) { error=std::current_exception(); }
    };
    auto done=wait();
    host.park();
    if (!done.try_result()) throw std::runtime_error("Incomplete initialization");
    if (error) std::rethrow_exception(error);
    return std::move(*value);
}
} // namespace fasrite
