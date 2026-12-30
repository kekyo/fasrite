#pragma once
#include <algorithm>
#include <chrono>
#include <cstdint>
#include <string>

namespace fasrite::metrics {
/// Optional counters, confined to the server's single dispatcher.
inline bool enabled = false;
/// Aggregate for one category of timed operations.
struct counter {
    uint64_t calls{}, bytes{}, ns{}, peak_ns{}; ///< Count, volume, elapsed and maximum elapsed nanoseconds.
};
inline counter hash, upload, md5, crc, copy, allocations, receive, transmit, gather, short_send, read, write,
    metadata_write, commit_build, lock_wait, data_sync, journal_sync, transactions, snapshot;

inline counter snapshot_start, snapshot_encode, snapshot_crc, snapshot_write, snapshot_sync, snapshot_publish;

/// Measures elapsed time, including suspension. Never sum overlapping intervals.
class timer {
    using clock = std::chrono::steady_clock;
    counter* target;
    clock::time_point start;
public:
    /// Start timing an operation if profiling is enabled.
    /// @param c Destination aggregate.
    explicit timer(counter& c) : target(enabled ? &c : nullptr) {
        if (target) start=clock::now();
    }
    /// Record an operation.
    /// @param bytes Bytes processed, if applicable.
    void finish(uint64_t bytes=0) const {
        if (!target) return;
        const uint64_t elapsed=std::chrono::duration_cast<std::chrono::nanoseconds>(clock::now()-start).count();
        ++target->calls;
        target->bytes+=bytes;
        target->ns+=elapsed;
        target->peak_ns=std::max(target->peak_ns,elapsed);
    }
};

/// Take a sample, resetting all counters on the dispatcher.
/// @return JSON object with a counter for each operation.
std::string sample();
} // namespace fasrite::metrics
