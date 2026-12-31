/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#pragma once
#include <algorithm>
#include <chrono>
#include <cstdint>
#include <string>
#include <vector>

namespace fasrite::metrics {
/// Optional counters, confined to the server's single dispatcher.
inline bool enabled = false;
/// Aggregate for one category of timed operations.
struct counter {
    uint64_t calls{}, bytes{}, ns{}, peak_ns{}; ///< Count, volume, elapsed and maximum elapsed nanoseconds.
    /// Add a worker's private counters after it has returned to the dispatcher.
    /// @param other Completed measurements for a single input.
    void merge(const counter& other) {
        calls+=other.calls;
        bytes+=other.bytes;
        ns+=other.ns;
        peak_ns=std::max(peak_ns,other.peak_ns);
    }
};
inline counter hash, upload, md5, crc, copy, allocations, receive, transmit, gather, short_send, read, write,
    metadata_write, commit_build, lock_wait, data_sync, journal_sync, transactions, snapshot;

inline counter hash_handoff;
inline uint64_t hash_active=0,hash_peak=0,hash_fallback=0;
inline counter extent_scan, extent_copy;
inline counter extent_alloc, extent_refs, extent_append, journal_encode;
/// One file transfer in logical response order, relative to its first read.
struct download {
    /// Timestamps in nanoseconds since the start of this transfer.
    struct part {
        uint64_t bytes{},submitted{},ready{},sending{},sent{}; ///< Length and read/send interval endpoints.
    };
    std::chrono::steady_clock::time_point start; ///< Time origin shared by concurrent reads.
    std::vector<part> parts; ///< First 512 parts, in wire order.
    size_t count{}; ///< All parts, including those outside the trace.
    /// @return Relative timestamp for a read or send event.
    uint64_t now() const {
        return std::chrono::duration_cast<std::chrono::nanoseconds>(
            std::chrono::steady_clock::now()-start).count();
    }
    /// Publish the completed trace to the next sample.
    void publish() const;
};
inline counter journal_crc, journal_delta, journal_compared;
inline counter blob_scan, table_scan, tag_scan, tag_index;
inline counter table_parse, table_rows;
inline counter snapshot_delta, snapshot_merge;
inline counter snapshot_start, snapshot_encode, snapshot_crc, snapshot_write, snapshot_sync, snapshot_publish;
inline counter save_failures,reused,retained;
inline uint64_t pending=0; ///< Unsaved periodic transactions, including those being saved.
/// @return Wall clock microseconds for correlation with client request traces.
uint64_t now_us();
/// Record a completed checkpoint on the dispatcher.
/// @param from Last saved sequence.
/// @param to Last transaction included.
/// @param keys Distinct keys changed since the previous save.
/// @param bytes Framed checkpoint length.
/// @param dirty First unsaved transaction time, in microseconds.
/// @param start Start of the save, in microseconds.
/// @param delta Whether this save extended the current chain.
void saved(uint64_t from,uint64_t to,size_t keys,uint64_t bytes,uint64_t dirty,uint64_t start,bool delta);

/// Record a bounded trace of commit preparation, including simultaneous limits.
/// @param queued Requests queued at entry.
/// @param updates Number of transactions persisted.
/// @param bytes Framed journal bytes.
/// @param ns Time to stage and undo changes, before sync.
/// @param empty Whether all pending requests were taken.
/// @param count Whether the request limit was reached.
/// @param volume Whether the byte limit was reached.
/// @param deadline Whether the time budget was exhausted.
void group(size_t queued,size_t updates,size_t bytes,uint64_t ns,bool empty,bool count,bool volume,bool deadline);
/// Associate a keep-alive timeout with a profiled HTTP response.
/// @param id Server connection number.
/// @param ms Elapsed idle time in milliseconds.
void idle(uint64_t id,uint64_t ms);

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
    /// @param exclude_ns Nested processing time to omit from a handoff.
    void finish(uint64_t bytes=0,uint64_t exclude_ns=0) const {
        if (!target) return;
        const uint64_t elapsed=std::chrono::duration_cast<std::chrono::nanoseconds>(clock::now()-start).count();
        ++target->calls;
        target->bytes+=bytes;
        const auto duration=elapsed-std::min(exclude_ns,elapsed);
        target->ns+=duration;
        target->peak_ns=std::max(target->peak_ns,duration);
    }
};

/// Take a sample, resetting all counters on the dispatcher.
/// @return JSON object with a counter for each operation.
std::string sample();
} // namespace fasrite::metrics
