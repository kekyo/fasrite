/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#pragma once
#include "http.h"
#include <deque>
#include <map>
#include <memory>
#include <optional>
#include <set>

namespace fasrite {
/// Metadata and query-string values indexed by name.
using properties = std::map<string, string, std::less<>>;
struct allocation;
struct table_value;
namespace metrics { struct download; }
using free_ranges = std::map<uint64_t,uint64_t>;

/// One immutable slice of a payload.
struct extent {
    static constexpr uint64_t hole = UINT64_MAX; ///< Sparse, zero-filled page offset.
    std::shared_ptr<const string> memory; ///< Shared memory payload or inline journal data.
    uint64_t offset; ///< First byte within the backing store.
    uint64_t size;   ///< Number of referenced bytes.
    std::shared_ptr<allocation> pin{}; ///< Keep the original disk allocation alive across slices.
    uint64_t logical=0; ///< Relative start within its immutable leaf.
};

/// Copy-on-write payload index. Logical offsets are relative to each leaf,
/// so a splice can reuse untouched leaves at a different logical position.
class extent_list {
    struct leaf {
        uint64_t bytes=0,inline_bytes=0;
        std::vector<extent> items;
    };
    struct segment {
        uint64_t offset;
        size_t first;
        std::shared_ptr<leaf> data;
    };
    struct layout {
        // An append can change the tail without copying the completed pages.
        std::shared_ptr<std::vector<segment>> prefix;
        segment tail{};
        size_t count=0;
        uint64_t bytes=0,inline_bytes=0;
        size_t completed() const { return prefix?prefix->size():0; }
        const segment& at(size_t i) const { return i==completed()?tail:(*prefix)[i]; }
        std::vector<segment>& edit_prefix();
    };
    std::shared_ptr<layout> root;
    layout& edit();
    void link(const std::shared_ptr<leaf>& data);
    size_t locate(size_t index) const;
    extent& writable(size_t index);
    friend class storage;
public:
    /// @return Number of extents, including holes.
    size_t size() const { return root?root->count:0; }
    /// @return True for an empty payload.
    bool empty() const { return !size(); }
    /// @return Byte count stored directly in metadata in file mode.
    uint64_t inline_size() const { return root?root->inline_bytes:0; }
    /// @param index Valid zero-based extent index.
    /// @return Borrowed extent until the next mutation.
    const extent& operator[](size_t index) const;
    /// @return Whether appending can safely grow the final allocation.
    bool private_tail() const { return root && root.unique() && root->tail.data.unique(); }
    /// @return First extent of a nonempty list.
    const extent& front() const { return (*this)[0]; }
    /// @return Last extent of a nonempty list.
    const extent& back() const { return root->tail.data->items.back(); }
    /// Append an immutable slice.
    /// @param part New slice to pin.
    void push_back(extent part);
    /// Extend the last unpublished contiguous extent.
    /// @param bytes Additional bytes.
    void extend(uint64_t bytes);
    /// Append a disjoint list in logical order.
    /// @param other Pinned source, distinct from this list.
    void append(const extent_list& other);
    /// Select an immutable subrange, sharing whole leaves.
    /// @param start Logical start byte.
    /// @param length Number of bytes requested.
    /// @return Pinned slices up to the end of the payload.
    extent_list range(uint64_t start,uint64_t length) const;
    /// @param index Extent index or size() for the end.
    /// @return Logical offset.
    uint64_t offset(size_t index) const;
    /// @param other Previous contents.
    /// @return Number of leading extents sharing the same leaves.
    size_t shared_prefix(const extent_list& other) const;
};

/// A storage record. Copies pin their payloads across asynchronous reads.
struct record {
    properties fields; ///< Persisted service properties.
    extent_list chunks; ///< Payload in logical order.
    uint64_t size = 0; ///< Logical byte length.
    uint64_t encoded_size = 0; ///< Framed payload contribution, including this key.
    std::shared_ptr<const table_value> decoded{}; ///< Typed Table data, rebuilt from the journal on restart.
};

/// Transaction mapping a key to either a replacement record or a deletion.
using changes = std::map<string, std::optional<record>>;

/// Transient proof of a pure append, filled during synchronous preparation.
struct append_delta {
    string_view key{}; ///< Target key owned by the request.
    const record* base{}; ///< Exact base selected after checking the conditions.
    uint64_t bytes{}; ///< Additional logical bytes.
    size_t extents{}; ///< Additional payload slices.
};

/// CRC64 value and implementation used for this call.
struct crc64_result {
    uint64_t value;
    bool simd;
};

/// Compute a checksum while reporting the selected implementation.
/// @param input New bytes.
/// @param previous Finalized value for preceding chunks.
/// @param disable_simd Mask detected acceleration for verification.
/// @return Finalized checksum and actual execution path.
crc64_result inspect_crc64(string_view input, uint64_t previous, bool disable_simd);

/// Compute a reflected CRC64/NVME over a chunk.
/// @param input New bytes.
/// @param previous Finalized value for preceding chunks.
/// @return Finalized CRC64.
uint64_t crc64(string_view input, uint64_t previous = 0);

/// CPU capacity shared by Blob accounts. Only the I/O dispatcher reserves slots.
struct digest_pool {
    cardio::dispatcher& primary; ///< All I/O and publication stay here.
    cardio::dispatcher& workers; ///< Independent checksum continuations.
    size_t limit; ///< Maximum running and queued chunks combined.
    size_t active=0; ///< Reserved on the I/O thread until the worker returns.
};

/// File-mode synchronization policy. Memory stores ignore this setting.
enum class durability {
    strict, ///< Synchronize each transaction before acknowledging it.
    group,  ///< Share a synchronization between queued transactions.
    periodic ///< Save committed keys in the background.
};

/// Service-local index with optional journal and immutable file extents.
class storage {
    io_engine& io;
    size_t buffers;
    promise<void> read_at(std::span<char> dest,uint64_t offset,const bool& cancel,
        metrics::download* trace,size_t part);
    string directory;
#ifdef _WIN32
    HANDLE data = INVALID_HANDLE_VALUE, journal = INVALID_HANDLE_VALUE, folder = INVALID_HANDLE_VALUE;
    uint64_t journal_offset = 0;
#else
    int data = -1, journal = -1, folder = -1;
#endif
    decltype(journal) spare=journal;
    uint64_t tail = 0, sequence = 0;
    uint64_t memory_size=0, memory_limit=UINT64_MAX;
    void account_payload(const changes& batch);
    uint64_t journal_bytes=0, journal_count=0;
    bool alternate=false;
    std::optional<promise<void>> rotation;
    promise<void> reset_spare();
    promise<void> rotate();
    std::shared_ptr<free_ranges> available = std::make_shared<free_ranges>();
    void restore_ranges();
    struct transaction;
    std::deque<transaction*> waiting;
    durability policy;
    bool running=false, failed=false;
    promise<void> drain();
    promise<void> spill_append(record& row);
    // Preserve only the first pre-commit value of keys ahead of the writer.
    struct checkpoint_view {
        std::optional<string> cursor;
        changes originals;
        bool delta=false;
    };
    uint64_t index_bytes=0;
    std::optional<checkpoint_view> freezing;
    bool encode_piece(string& block);
    promise<void> checkpoint(bool rotating);
    void replay(string_view bytes,bool snapshot,bool delta=false);
    static constexpr unsigned max_deltas=3;
    std::set<string> changed_keys,saving_keys;
    // First replacement since each boundary. Readers, versions and copies
    // retain independent references through the same immutable extent lists.
    std::map<string,extent_list> held,saving_held;
    bool retrying=false,publishing=false;
    promise<void> sync_payloads(const std::vector<allocation*>& dirty);
    promise<void> sync_generation();
    uint64_t dirty_since=0;
    bool periodic() const { return policy==durability::periodic && !directory.empty(); }
    uint64_t saved_sequence=0,delta_bytes=0;
    unsigned generations=0;
    promise<void> publish(const string& name);
    promise<void> publish_head(uint64_t seq,unsigned count);
    promise<void> restore_deltas();
    promise<void> retire(unsigned count);
public:
    /// Create an empty store.
    /// @param queue Shared dispatcher ring.
    /// @param mode File synchronization policy. Standalone adapters synchronize each update.
    /// @param depth Number of transfer buffers including the active buffer.
    explicit storage(io_engine& queue,durability mode=durability::strict,size_t depth=2)
        : io(queue),buffers(depth),policy(mode) {}
    storage(const storage&) = delete;
    storage& operator=(const storage&) = delete;
    ~storage();

    /// Cancellation signal for background work during server shutdown.
    /// @return Dispatcher-local token.
    cardio::cancellation stopping() const {
        return io.stopping.get_cancellation();
    }

    using registry=std::map<string,storage*,std::less<>>;
    bool skip_api_version_check=false; ///< Bypass the HTTP API version check.
    string owner; ///< Account owning the metadata and extents.
    std::shared_ptr<uint64_t> remaining_bytes; ///< Payload capacity shared by all in-memory Blob and Queue stores.
    digest_pool* digests=nullptr; ///< Optional process-wide checksum workers.
    const registry* peers=nullptr; ///< Service-local accounts available for authorized copies.
    std::map<string, record, std::less<>> rows; ///< Ordered record index.


    /// Current Blob keys grouped by tag name and value, in listing order.
    std::map<std::pair<string,string>,std::set<string>> tag_keys;

    /// Limit logical in-memory payloads, including all categories in this store.
    /// @param bytes New ceiling in bytes.
    /// @return False when the limit would invalidate existing records.
    bool set_limit(uint64_t bytes);
    /// @return In-memory payload ceiling, in bytes.
    uint64_t size_limit() const { return memory_limit; }
    /// @return Total logical bytes of published in-memory records.
    uint64_t total_size() const { return memory_size; }

    /// Restore a service directory before accepting requests.
    /// @param root Local storage root, or empty for memory mode.
    /// @param service Service directory name.
    /// @return Completion of recovery.
    promise<void> restore(string root, string service);
    /// Run one non-overlapping save loop for this store until listener shutdown.
    /// @return Completion once the timer and any active save have stopped.
    promise<void> autosave();
    /// Save any remaining periodic changes after all requests and timers finish.
    /// @return False if publication failed or requires recovery.
    promise<bool> flush();
    /// Read a bounded account configuration through the platform I/O backend.
    /// @param path JSON configuration selected by the operator.
    /// @return Contents of the configuration.
    promise<string> read_config(string path);

    /// Publish account settings atomically before serving any requests.
    /// @param path Target path in the locked workspace.
    /// @param content Serialized account flags, without credentials.
    promise<void> write_config(string path,string content);
    /// Append a bounded slice to a private, uncommitted record.
    /// @param row Payload to extend.
    /// @param bytes Data valid until completion.
    /// @param cancel Optional cooperative cancellation flag valid until completion.
    /// @return Write completion.
    promise<void> append(record& row, string_view bytes,const bool* cancel=nullptr);
    /// Move a complete small file-mode payload into its journal record.
    /// @param row Empty, unpublished record.
    /// @param bytes Payload, consumed only on success.
    /// @return Whether a separate extent write can be omitted.
    bool embed(record& row,string& bytes) const;
    /// A synchronous observer can return an empty optional. A suspended one
    /// must complete before the reader reuses or transfers its buffer.
    using observer=std::function<std::optional<promise<void>>(string_view)>;
    /// Receive a body into a private record, preserving byte order.
    /// @param row Unpublished destination.
    /// @param in Bounded HTTP input.
    /// @param allow_inline Consider embedding the entire body in the journal.
    /// @param consume Checksum callback before ownership transfer.
    /// @param length Announced Content-Length, empty for a chunked stream.
    /// @return Completion of all payload writes.
    promise<void> upload(record& row,body_reader& in,bool allow_inline,const observer& consume,string_view length={});
    /// Stream the logical contents of a pinned record.
    /// @param row Stable copy of the record.
    /// @param out HTTP output stream.
    /// @return Transfer completion.
    promise<void> send(const record& row, response_writer& out);
    /// Serialize preparation and publish one atomic update under the selected policy.
    /// @param prepare Synchronous validation and staging callback, in arrival order.
    /// @param delta Optional append details valid through completion. The callback
    /// must leave every preceding extent unchanged when supplying this hint.
    /// @return Completion once published, or the error from validation or storage.
    promise<void> transact(std::function<void(changes&)> prepare,const append_delta* delta=nullptr);
};

struct context;
/// Read an account's versioning policy at the start of an authenticated operation.
using version_policy=std::function<promise<bool>(const context&)>;

/// Configure the Blob handler.
/// @param store Shared backing store for all connections.
/// @param versioning Retain previous blob versions when enabled.
/// @param config Optional account settings file, reread before each operation.
/// @param policy Optional dynamic policy, also invoked for individual batch operations.
/// @return Request handler for the Blob listener.
handler blob_service(storage& store,bool versioning,string config={},version_policy policy={});
/// Create the Queue request handler and rebuild its visibility indexes.
/// @param store Queue service store.
/// @return Request handler.
handler queue_service(storage& store);
/// Create the Table service handler.
/// @param store Table service store.
/// @return Request handler.
handler table_service(storage& store);
} // namespace fasrite
