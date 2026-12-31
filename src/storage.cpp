/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include "storage.h"
#include "tags.h"
#ifdef FASRITE_MEMCHECK
#include <valgrind/memcheck.h>
#endif
#include "metrics.h"
#include <algorithm>
#include <array>
#include <charconv>
#include <filesystem>
#include <iostream>
#ifndef _WIN32
#include <fcntl.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

namespace fasrite {

static void failure_point([[maybe_unused]] string_view point) {
#ifdef FASRITE_TEST
    if (auto name=std::getenv("FASRITE_FAIL_AT");name && name==point) {
        static unsigned hits=0;
        const auto after=std::getenv("FASRITE_FAIL_AFTER")?1U:0U;
        if (hits++<after || (hits>after+1 && std::getenv("FASRITE_FAIL_ONCE"))) return;
        throw std::runtime_error("Injected failure: "+string(point));
    }
#endif
}

static void cut_power([[maybe_unused]] string_view phase) {
#ifdef FASRITE_TEST
    if (auto point=std::getenv("FASRITE_CUT_AT");point && phase==point) std::_Exit(71);
#endif
}

// Each allocation owns [first,end). Keep the prior durable reference through
// WAL synchronization or checkpoint publication. Readers and snapshots also pin it.
struct allocation {
    std::weak_ptr<free_ranges> pool;
    uint64_t first,end;
    bool dirty=false; // Recovered extents are already durable.
    allocation(const std::shared_ptr<free_ranges>& ranges,uint64_t start,uint64_t limit)
        : pool(ranges),first(start),end(limit) {}
    ~allocation() {
        auto ranges=pool.lock();
        if (!ranges) return;
        auto next=ranges->lower_bound(first);
        if (next!=ranges->end() && next->first==end) {
            end=next->second;
            next=ranges->erase(next);
        }
        if (next!=ranges->begin() && std::prev(next)->second==first) std::prev(next)->second=end;
        else ranges->emplace_hint(next,first,end);
    }
};

void storage::restore_ranges() {
    std::vector<extent*> used;
    for (auto& [key,row]:rows)
        for (size_t i=0;i<row.chunks.size();++i) {
            auto& chunk=row.chunks.writable(i);
            if (!chunk.memory && chunk.offset!=extent::hole) used.push_back(&chunk);
        }
    std::sort(used.begin(),used.end(),[](auto a,auto b){return a->offset<b->offset;});
    uint64_t cursor=0;
    std::shared_ptr<allocation> group;
    for (auto part:used) {
        if (cursor<part->offset) available->emplace(cursor,part->offset);
        if (part->offset>=cursor) group=std::make_shared<allocation>(available,part->offset,part->offset+part->size);
        cursor=std::max(cursor,part->offset+part->size);
        group->end=cursor;
        part->pin=group;
    }
    if (cursor<tail) available->emplace(cursor,tail);
}

static void number(string& dest, uint64_t n) {
    for (unsigned i = 0; i < 8; ++i) dest.push_back(static_cast<char>(n >> (8*i)));
}

static void field(string& dest, string_view text) {
    number(dest, text.size());
    dest += text;
}

static uint64_t read_number(string_view& src) {
    if (src.size() < 8) throw std::runtime_error("Truncated metadata");
    uint64_t n = 0;
    for (unsigned i = 0; i < 8; ++i) n |= uint64_t(static_cast<unsigned char>(src[i])) << (8*i);
    src.remove_prefix(8);
    return n;
}

static string read_field(string_view& src) {
    auto n = read_number(src);
    if (n > src.size()) throw std::runtime_error("Invalid metadata field");
    string result(src.substr(0,n));
    src.remove_prefix(n);
    return result;
}

// Distinct from both a physical file offset and the all-ones sparse marker.
static constexpr uint64_t embedded=extent::hole-1;
static constexpr size_t inline_limit=1024;

// Count the actual owners, including data still pinned by a reader, checkpoint
// or snapshot. All journal payload ownership stays on the I/O dispatcher.
struct journal_body {
    static inline size_t live=0;
    string data;
    size_t cost() const { return data.capacity()+sizeof(journal_body)+sizeof(extent); }
    explicit journal_body(string bytes):data(std::move(bytes)) { live+=cost(); }
    ~journal_body() { live-=cost(); }
};

static std::shared_ptr<const string> keep_body(string bytes) {
    auto body=std::make_shared<journal_body>(std::move(bytes));
    return {body,&body->data};
}

static constexpr size_t append_limit=64*1024;
static constexpr size_t body_budget=64*1024*1024;

static void encode_extent(string& payload,const extent& chunk) {
    number(payload,chunk.memory?embedded:chunk.offset);
    number(payload,chunk.size);
    if (chunk.memory) payload.append(*chunk.memory,chunk.offset,chunk.size);
}

// Snapshot size includes the complete record even for a short WAL patch.
static uint64_t full_size(string_view key,const record& row) {
    uint64_t bytes=40+key.size()+16*row.chunks.size();
    for (const auto& [name,value]:row.fields) bytes+=16+name.size()+value.size();
    bytes+=row.chunks.inline_size();
    return bytes;
}

static void encode(string& payload, string_view key, const record* row) {
    field(payload, key);
    number(payload, row != nullptr);
    if (!row) return;
    number(payload, row->size);
    number(payload, row->fields.size());
    for (auto& [name,value] : row->fields) {
        field(payload,name);
        field(payload,value);
    }
    number(payload,row->chunks.size());
    for (size_t i=0;i<row->chunks.size();++i) encode_extent(payload,row->chunks[i]);
}

static bool same_extent(const extent& a,const extent& b) {
    if (metrics::enabled) ++metrics::journal_compared.calls;
    return a.memory==b.memory && a.offset==b.offset && a.size==b.size;
}

// Operation 2 updates named properties and replaces a contiguous extent
// interval. References are to the immediately preceding committed state.
static void encode_update(string& payload,const string& key,record& row,const record* old,size_t prefix) {
    const auto start=payload.size();
    if (old && !key.starts_with("e/") && !key.starts_with("t/")) {
        const size_t common=std::min(old->chunks.size(),row.chunks.size());
        size_t first=prefix,last=0;
        while (first<common && same_extent(old->chunks[first],row.chunks[first])) ++first;
        while (first+last<common && same_extent(old->chunks[old->chunks.size()-1-last],
                row.chunks[row.chunks.size()-1-last])) ++last;
        if (first || last || !common || row.fields.contains("x-ms-blob-sequence-number")) {
            field(payload,key);
            number(payload,2);
            number(payload,old->size);
            number(payload,old->chunks.size());
            number(payload,row.size);
            // Separate lists distinguish a removed property from an empty value.
            auto count_at=payload.size();
            number(payload,0);
            uint64_t removed=0;
            for (const auto& [name,value]:old->fields) if (!row.fields.contains(name)) {
                ++removed;
                field(payload,name);
            }
            for (unsigned i=0;i<8;++i) payload[count_at+i]=static_cast<char>(removed>>(i*8));
            count_at=payload.size();
            number(payload,0);
            uint64_t changed=0;
            for (const auto& [name,value]:row.fields) {
                auto it=old->fields.find(name);
                if (it!=old->fields.end() && it->second==value) continue;
                ++changed;
                field(payload,name);
                field(payload,value);
            }
            for (unsigned i=0;i<8;++i) payload[count_at+i]=static_cast<char>(changed>>(i*8));
            number(payload,first);
            number(payload,last);
            number(payload,row.chunks.size()-first-last);
            for (size_t i=first;i<row.chunks.size()-last;++i) encode_extent(payload,row.chunks[i]);
            row.encoded_size=full_size(key,row);
            if (payload.size()-start<row.encoded_size) {
                if (metrics::enabled) {
                    ++metrics::journal_delta.calls;
                    metrics::journal_delta.bytes+=row.encoded_size-(payload.size()-start);
                }
                return;
            }
            payload.resize(start);
        }
    }
    encode(payload,key,&row);
    row.encoded_size=payload.size()-start;
}

// A complemented length distinguishes an interrupted tail from a corrupt header.
static string frame(uint64_t seq, string_view payload) {
    string result;
    number(result,payload.size());
    number(result,~uint64_t(payload.size()));
    number(result,seq);
    result += payload;
    metrics::timer elapsed(metrics::journal_crc);
    const auto crc=crc64(result);
    elapsed.finish(result.size());
    number(result,crc);
    return result;
}

void storage::replay(string_view bytes,bool snapshot,bool delta) {
    if (delta && bytes.empty()) throw std::runtime_error("Missing checkpoint generation");
    while (!bytes.empty()) {
        auto start = bytes;
        if (bytes.size() < 16 && !snapshot) return;
        auto n = read_number(bytes);
        if (read_number(bytes) != ~n) throw std::runtime_error("Damaged metadata header");
        if (!snapshot && (bytes.size() < 16 || n > bytes.size()-16)) return;
        if (bytes.size() < 16 || n > bytes.size()-16) throw std::runtime_error("Truncated checkpoint");
        auto seq = read_number(bytes);
        auto payload = bytes.substr(0,n);
        bytes.remove_prefix(n);
        if (read_number(bytes) != crc64(start.substr(0,n+24))) throw std::runtime_error("Metadata checksum mismatch");
        if (snapshot && !bytes.empty()) throw std::runtime_error("Invalid checkpoint length");
        if (!snapshot && seq <= sequence) continue; // Crash between checkpoint and journal replacement.
        if (!snapshot && seq != sequence + 1) throw std::runtime_error("Missing transaction");
        if (delta && (seq<=sequence || read_number(payload)!=sequence))
            throw std::runtime_error("Discontinuous checkpoint chain");
        sequence = seq;
        while (!payload.empty()) {
            const auto before=payload.size();
            auto key = read_field(payload);
            const auto op=read_number(payload);
            if (!op) {
                rows.erase(key);
                continue;
            }
            record row;
            if (op==2 && !snapshot) {
                auto old=rows.find(key);
                if (old==rows.end() || read_number(payload)!=old->second.size ||
                    read_number(payload)!=old->second.chunks.size())
                    throw std::runtime_error("Missing journal patch base");
                row=std::move(old->second);
                row.size=read_number(payload);
                for (auto count=read_number(payload);count;--count)
                    if (!row.fields.erase(read_field(payload))) throw std::runtime_error("Missing journal property");
            } else if (op==1) row.size=read_number(payload);
            else throw std::runtime_error("Unknown metadata operation");
            for (auto count = read_number(payload); count; --count) {
                auto name = read_field(payload);
                row.fields.insert_or_assign(std::move(name),read_field(payload));
            }
            uint64_t remaining = row.size;
            extent_list suffix;
            if (op==2) {
                auto first=read_number(payload),last=read_number(payload);
                if (first>row.chunks.size() || last>row.chunks.size()-first)
                    throw std::runtime_error("Invalid journal extent range");
                const auto end=row.chunks.offset(first);
                const auto tail_start=row.chunks.offset(row.chunks.size()-last);
                const auto tail_bytes=row.chunks.offset(row.chunks.size())-tail_start;
                if (end>remaining || tail_bytes>remaining-end) throw std::runtime_error("Invalid retained extent");
                remaining-=end+tail_bytes;
                suffix=row.chunks.range(tail_start,tail_bytes);
                row.chunks=row.chunks.range(0,end);
            }
            for (auto count = read_number(payload); count; --count) {
                auto offset = read_number(payload);
                auto size = read_number(payload);
                if (size>remaining) throw std::runtime_error("Invalid payload length");
                remaining-=size;
                if (offset==embedded) {
                    if (!size || size>inline_limit || size>payload.size())
                        throw std::runtime_error("Invalid inline payload");
                    row.chunks.push_back({keep_body(string(payload.substr(0,size))),0,size});
                    payload.remove_prefix(size);
                } else {
                    if (offset!=extent::hole && (offset>tail || size>tail-offset))
                        throw std::runtime_error("Missing payload extent");
                    row.chunks.push_back({nullptr,offset,size});
                }
            }
            if (remaining) throw std::runtime_error("Incomplete payload");
            row.chunks.append(suffix);
            row.encoded_size=op==2?full_size(key,row):before-payload.size();
            rows.insert_or_assign(std::move(key), std::move(row));
        }
    }
}

#ifdef _WIN32
static void checked_file(BOOL ok) {
    if (!ok) throw std::system_error(GetLastError(),std::system_category());
}

static HANDLE open_file(const string& path,DWORD disposition) {
    HANDLE file=CreateFileW(std::filesystem::path(path).c_str(),GENERIC_READ|GENERIC_WRITE,0,nullptr,
        disposition,FILE_ATTRIBUTE_NORMAL|FILE_FLAG_OVERLAPPED,nullptr);
    checked_file(file!=INVALID_HANDLE_VALUE);
    return file;
}

static uint64_t file_length(HANDLE handle) {
    LARGE_INTEGER size{};
    checked_file(GetFileSizeEx(handle,&size));
    return size.QuadPart;
}

struct local_file {
    HANDLE handle;
    explicit local_file(HANDLE file):handle(file) {}
    local_file(const local_file&)=delete;
    local_file& operator=(const local_file&)=delete;
    ~local_file(){CloseHandle(handle);}
};

static promise<string> load(string path,size_t limit=SIZE_MAX) {
    if (!std::filesystem::exists(path)) co_return string{};
    local_file file(open_file(path,OPEN_EXISTING));
    const auto length=file_length(file.handle);
    if (length>limit) throw std::runtime_error("File exceeds configured size limit");
    string content(length,'\0');
    auto bytes=std::as_writable_bytes(std::span(content));
    while (!bytes.empty()) {
        auto n=co_await cardio::win32::read(file.handle,bytes.first(std::min<size_t>(bytes.size(),1<<20)),content.size()-bytes.size());
        if (!n) throw std::runtime_error("Short metadata read");
        bytes=bytes.subspan(n);
    }
    co_return content;
}

static promise<void> save(HANDLE file,string content,uint64_t& offset,bool log=false,bool sync=true) {
    if (log) failure_point("journal-write");
    metrics::timer writing(log?metrics::metadata_write:metrics::snapshot_write);
    auto bytes=std::as_bytes(std::span(content));
    while (!bytes.empty()) {
        auto n=co_await cardio::win32::write(file,bytes.first(std::min<size_t>(bytes.size(),1<<20)),offset);
        if (!n) throw std::runtime_error("Short metadata write");
        offset+=n;
        bytes=bytes.subspan(n);
    }
    writing.finish(content.size());
    if (!sync) co_return;
    if (log) failure_point("journal-sync");
    else failure_point("checkpoint-sync");
    metrics::timer elapsed(log?metrics::journal_sync:metrics::snapshot_sync);
    checked_file(FlushFileBuffers(file));
    elapsed.finish();
}

storage::~storage() {
    if (spare!=INVALID_HANDLE_VALUE) CloseHandle(spare);
    if (journal!=INVALID_HANDLE_VALUE) CloseHandle(journal);
    if (data!=INVALID_HANDLE_VALUE) CloseHandle(data);
    if (folder!=INVALID_HANDLE_VALUE) CloseHandle(folder);
}
#else
static promise<void> make_directory(io_engine& io, const string& path) {
    try {
        co_await io.mkdir(path, 0700);
    } catch (const std::system_error& e) {
        if (e.code().value() != EEXIST) throw;
    }
}

static promise<string> load(io_engine& io, const string& path,size_t limit=SIZE_MAX) {
    int fd;
    try {
        fd = co_await io.open(path, O_RDONLY | O_CLOEXEC);
    } catch (const std::system_error& e) {
        if (e.code().value() == ENOENT) co_return string{};
        throw;
    }
    string content;
    try {
        std::array<char, 65536> buffer;
        for (;;) {
            auto n = co_await io.read(fd, std::as_writable_bytes(std::span(buffer)));
            if (!n) break;
#ifdef FASRITE_MEMCHECK
            // The kernel writes directly through io_uring, outside Memcheck.
            VALGRIND_MAKE_MEM_DEFINED_IF_ADDRESSABLE(buffer.data(),n);
#endif
            if (n>limit-content.size()) throw std::runtime_error("File exceeds configured size limit");
            content.append(buffer.data(),n);
        }
    } catch (...) {
        ::close(fd);
        throw;
    }
    co_await io.close(fd);
    co_return content;
}

static promise<void> save(io_engine& io, int fd, string content,bool log=false,bool sync=true) {
    if (log) failure_point("journal-write");
    metrics::timer writing(log?metrics::metadata_write:metrics::snapshot_write);
    auto bytes = std::as_bytes(std::span(content));
    while (!bytes.empty()) {
        auto n = co_await io.write(fd, bytes.first(std::min<size_t>(bytes.size(), 1<<20)));
        if (!n) throw std::runtime_error("Short metadata write");
        bytes = bytes.subspan(n);
    }
    writing.finish(content.size());
    if (!sync) co_return;
    if (log) failure_point("journal-sync");
    else failure_point("checkpoint-sync");
    metrics::timer elapsed(log?metrics::journal_sync:metrics::snapshot_sync);
    co_await io.fsync(fd);
    elapsed.finish();
}

storage::~storage() {
    if (spare>=0) ::close(spare);
    if (journal >= 0) ::close(journal);
    if (data >= 0) ::close(data);
    if (folder >= 0) ::close(folder);
}
#endif

promise<string> storage::read_config(string path) {
#ifdef _WIN32
    return load(std::move(path),65536);
#else
    return load(io,std::move(path),65536);
#endif
}

// Own the path components in the coroutine frame across suspended recovery.
// cppcheck-suppress passedByValue
promise<void> storage::restore(string root, string service) {
    if (root.empty()) co_return;
#ifdef FASRITE_TEST
    if (std::getenv("FASRITE_PERIODIC")) policy=durability::periodic;
#endif
    directory = root + "/" + service + "/";
#ifdef _WIN32
    std::filesystem::create_directories(directory);
    folder=open_file(directory+".lock",OPEN_ALWAYS);
    if (service!="table") {
        std::filesystem::create_directories(directory+"extents");
        data=open_file(directory+"extents/00000001.dat",OPEN_ALWAYS);
        tail=file_length(data);
    }
    auto snapshot=co_await load(directory+"metadata.snapshot");
    auto log=co_await load(directory+"metadata.journal");
    auto other=co_await load(directory+"metadata.journal.1");
#else
    std::filesystem::path current;
    for (auto& part : std::filesystem::path(directory)) {
        current /= part;
        if (!part.empty() && part != "/") co_await make_directory(io,current.string());
    }
    folder = co_await io.open(directory,O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (flock(folder,LOCK_EX | LOCK_NB) < 0) throw std::system_error(errno,std::generic_category(),"Storage directory locked");
    if (service != "table") {
        co_await make_directory(io,directory + "extents");
        data = co_await io.open(directory+"extents/00000001.dat",O_RDWR | O_CREAT | O_CLOEXEC,0600);
        tail = co_await io.size(data);
        int extents = co_await io.open(directory+"extents",O_RDONLY | O_DIRECTORY | O_CLOEXEC);
        co_await io.fsync(extents);
        co_await io.close(extents);
    }
    auto snapshot = co_await load(io,directory + "metadata.snapshot");
    auto log = co_await load(io,directory + "metadata.journal");
    auto other=co_await load(io,directory+"metadata.journal.1");
#endif
    replay(snapshot, true);
    co_await restore_deltas();
    saved_sequence=sequence;
    // Either journal can be newer. An incomplete first frame contributes
    // no transactions. replay checks sequence continuity and frame CRCs.
    auto first=[](string_view bytes) {
        if (bytes.size()<24) return UINT64_MAX;
        bytes.remove_prefix(16);
        return read_number(bytes);
    };
    if (first(other)<first(log)) log.swap(other);
    replay(log, false);
    replay(other, false);
    for (const auto& [key,row]:rows) index_bytes+=row.encoded_size;
    restore_ranges();
    if (service=="blob") for (const auto& [key,row]:rows)
        if (key.starts_with("b/")) index_tags(*this,key,row,true);
    failure_point("startup");
    // A clean periodic store already has a complete recovery point. Leave
    // its chain in place. Compact a previous policy's WAL before truncating it.
    if (periodic() && log.empty() && other.empty()) co_return;
    co_await checkpoint(false);
    alternate=true;
    co_await reset_spare();
    std::swap(journal,spare);
    alternate=false;
    co_await reset_spare();
#ifndef _WIN32
    co_await io.fsync(folder);
#endif
}

static string generation_name(unsigned n) {
    return "metadata.delta."+std::to_string(n);
}

// The head is replaced only after its entire chain is durable. A newer
// full snapshot supersedes a stale head left by interrupted reclamation.
promise<void> storage::restore_deltas() {
#ifdef _WIN32
    auto head=co_await load(directory+"metadata.head",32);
#else
    auto head=co_await load(io,directory+"metadata.head",32);
#endif
    if (head.empty()) co_return;
    string_view cursor=head;
    auto count=read_number(cursor);
    if (!count || count>max_deltas || read_number(cursor)!=~count)
        throw std::runtime_error("Invalid checkpoint generation count");
    auto last=read_number(cursor);
    if (read_number(cursor)!=crc64(string_view(head).substr(0,24)))
        throw std::runtime_error("Damaged checkpoint head");
    generations=static_cast<unsigned>(count);
    if (sequence>=last) {
        generations=0;
        co_return;
    }
    for (unsigned n=1;n<=generations;++n) {
#ifdef _WIN32
        auto bytes=co_await load(directory+generation_name(n));
#else
        auto bytes=co_await load(io,directory+generation_name(n));
#endif
        replay(bytes,true,true);
        delta_bytes+=bytes.size();
    }
    if (sequence!=last) throw std::runtime_error("Incomplete checkpoint chain");
    co_return;
}

promise<void> storage::publish(const string& name) {
    const auto next=directory+"metadata.next";
    const bool commit=periodic() && (name=="metadata.head" || name=="metadata.snapshot");
#ifdef _WIN32
    publishing=commit;
    checked_file(MoveFileExW(std::filesystem::path(next).c_str(),std::filesystem::path(directory+name).c_str(),
        MOVEFILE_REPLACE_EXISTING|MOVEFILE_WRITE_THROUGH));
    if (commit) failure_point("publish-sync");
    co_return;
#else
    co_await io.rename(next,directory+name);
    publishing=commit;
    if (commit) failure_point("publish-sync");
    co_await io.fsync(folder);
#endif
}

promise<void> storage::write_config(string path,string content) {
    if (content.size()>65536) throw std::invalid_argument("Account settings exceed 64 KiB");
    const auto next=path+".next";
#ifdef _WIN32
    {
        local_file file(open_file(next,CREATE_ALWAYS));
        uint64_t offset=0;
        co_await save(file.handle,std::move(content),offset);
    }
    checked_file(MoveFileExW(std::filesystem::path(next).c_str(),std::filesystem::path(path).c_str(),
        MOVEFILE_REPLACE_EXISTING|MOVEFILE_WRITE_THROUGH));
#else
    const auto parent=std::filesystem::path(path).parent_path();
    int fd=co_await io.open(next,O_CREAT|O_TRUNC|O_WRONLY|O_CLOEXEC|O_NOFOLLOW,0600);
    try { co_await save(io,fd,std::move(content)); }
    catch (...) { ::close(fd); throw; }
    co_await io.close(fd);
    co_await io.rename(next,path);
    fd=co_await io.open(parent.empty()?".":parent.string(),O_RDONLY|O_DIRECTORY|O_CLOEXEC);
    try { co_await io.fsync(fd); }
    catch (...) { ::close(fd); throw; }
    co_await io.close(fd);
#endif
}

promise<void> storage::publish_head(uint64_t seq,unsigned count) {
    failure_point("head-write");
    string head;
    number(head,count);
    number(head,~uint64_t(count));
    number(head,seq);
    number(head,crc64(head));
    const auto next=directory+"metadata.next";
#ifdef _WIN32
    {
        local_file file(open_file(next,CREATE_ALWAYS));
        uint64_t offset=0;
        co_await save(file.handle,std::move(head),offset);
    }
#else
    int fd=co_await io.open(next,O_CREAT|O_TRUNC|O_WRONLY|O_CLOEXEC,0600);
    try { co_await save(io,fd,std::move(head)); }
    catch (...) { ::close(fd); throw; }
    co_await io.close(fd);
#endif
    co_await publish("metadata.head");
}

promise<void> storage::retire(unsigned count) {
    for (unsigned n=0;n<=count;++n) {
        auto path=directory+(n?generation_name(n):"metadata.head");
#ifdef _WIN32
        std::filesystem::remove(path);
#else
        try { co_await io.unlink(path); }
        catch (const std::system_error& error) {
            if (error.code().value()!=ENOENT) throw;
        }
#endif
    }
#ifndef _WIN32
    co_await io.fsync(folder);
#endif
    co_return;
}

promise<void> storage::reset_spare() {
    auto path=directory+(alternate?"metadata.journal":"metadata.journal.1");
#ifdef _WIN32
    if (spare!=INVALID_HANDLE_VALUE) checked_file(CloseHandle(std::exchange(spare,INVALID_HANDLE_VALUE)));
    spare=open_file(path,CREATE_ALWAYS);
    checked_file(FlushFileBuffers(spare));
    co_return;
#else
    if (spare>=0) co_await io.close(std::exchange(spare,-1));
    spare=co_await io.open(path,O_CREAT|O_TRUNC|O_WRONLY|O_CLOEXEC,0600);
    co_await io.fsync(spare);
#endif
}

promise<void> storage::rotate() {
    try {
        std::swap(journal,spare);
        alternate=!alternate;
        journal_count=journal_bytes=0;
#ifdef _WIN32
        journal_offset=0;
#endif
        cut_power("switch");
        const auto previous=generations;
        co_await checkpoint(true);
        cut_power("published");
        co_await reset_spare();
#if defined(FASRITE_TEST) && !defined(_WIN32)
        if (auto phase=std::getenv("FASRITE_TRACE_STREAM"); phase && string_view(phase)=="slice")
            std::cout<<"retired"<<std::endl;
#endif
        if (generations) cut_power("delta-retired");
        else if (previous) cut_power("merge-retired");
        cut_power("retired");
    } catch (...) {
        failed=true;
        throw;
    }
}

// Resume from a key, never from an iterator across a suspension. A missing
// original marks a later insert. Replacements and deletions retain old pins.
bool storage::encode_piece(string& block) {
    auto& [cursor,originals,delta]=*freezing;
    if (delta) {
        auto key=cursor?saving_keys.upper_bound(*cursor):saving_keys.begin();
        while (key!=saving_keys.end() && block.size()<256*1024) {
            cursor=*key++;
            if (auto old=originals.find(*cursor);old!=originals.end()) {
                encode(block,*cursor,old->second?&*old->second:nullptr);
                originals.erase(old);
            } else {
                auto live=rows.find(*cursor);
                encode(block,*cursor,live==rows.end()?nullptr:&live->second);
            }
        }
        return key==saving_keys.end();
    }
    auto live=cursor?rows.upper_bound(*cursor):rows.begin();
    while (live!=rows.end() || !originals.empty()) {
        auto old=originals.begin();
        if (old!=originals.end() && (live==rows.end() || old->first<=live->first)) {
            if (live!=rows.end() && old->first==live->first) ++live;
            if (old->second) encode(block,old->first,&*old->second);
            cursor=old->first;
            originals.erase(old);
        } else {
            encode(block,live->first,&live->second);
            cursor=live->first;
            ++live;
        }
        if (block.size()>=256*1024) break;
    }
    return live==rows.end() && originals.empty();
}

#if defined(FASRITE_TEST) && !defined(_WIN32)
static promise<void> stream_event(io_engine& io,string_view event);

static promise<void> pause_save(io_engine& io,string_view event) {
    auto phase=std::getenv("FASRITE_PAUSE_SAVE");
    if (!phase || event!=phase) co_return;
    std::cout<<event<<std::endl;
    std::array<std::byte,1> ack{};
    if (!(co_await io.read(STDIN_FILENO,ack))) throw std::runtime_error("Observer exited");
    if (ack[0]==std::byte{'x'}) std::_Exit(71);
    co_return;
}
#endif

promise<void> storage::autosave() {
    if (!periodic()) co_return;
    using clock=std::chrono::steady_clock;
    constexpr auto interval=std::chrono::seconds(5);
    auto next=clock::now()+interval;
    const auto stop=stopping();
    for (;;) {
        try {
#if defined(FASRITE_TEST) && !defined(_WIN32)
            auto mode=std::getenv("FASRITE_PERIODIC");
            if (mode && string_view(mode)=="manual") {
                co_await cardio::from_fd(STDIN_FILENO,cardio::fd_event::read,stop);
                std::array<std::byte,1> cmd{};
                if (!(co_await io.read(STDIN_FILENO,cmd))) co_return;
                if (cmd[0]==std::byte{'x'}) std::_Exit(71);
            } else
#endif
            {
                auto now=clock::now();
                if (now<next) co_await cardio::promises::delay(
                    std::chrono::ceil<std::chrono::milliseconds>(next-now).count(),stop);
                // Coalesce missed ticks. Never postpone a deadline on a write.
                now=clock::now();
                next+=interval*(1+std::max<int64_t>(0,(now-next)/interval));
            }
        } catch (const cardio::canceled_exception&) { co_return; }
        if (stop.is_cancellation_requested()) co_return;
        [[maybe_unused]] const bool dirty=sequence!=saved_sequence;
        const bool saved=co_await flush();
#if defined(FASRITE_TEST) && !defined(_WIN32)
        if (std::getenv("FASRITE_PERIODIC")) std::cout<<(!saved?"failed":dirty?"saved":"idle")<<std::endl;
#endif
        if (!saved && failed) co_return;
    }
}

promise<bool> storage::flush() {
    if (!periodic()) co_return true;
    if (failed) co_return false;
    if (sequence==saved_sequence) co_return true;
    const auto since=dirty_since;
    try {
        co_await checkpoint(true);
        retrying=false;
        co_return true;
    } catch (const std::exception& e) {
        if (metrics::enabled) ++metrics::save_failures.calls;
        std::cerr<<directory<<"periodic save: "<<e.what()<<std::endl;
        freezing.reset();
        if (publishing) {
            // The recovery pointer may have moved. Keep both generations
            // pinned and don't overwrite any part of either chain.
            failed=true;
        } else {
            // The prior head is still authoritative. A key touched on both
            // sides of the boundary needs only its earliest durable payload.
            for (const auto& key:saving_keys) held.erase(key);
            held.merge(saving_held);
            changed_keys.merge(saving_keys);
            saving_keys.clear();
            dirty_since=since;
            retrying=true;
        }
        co_return false;
    }
}

promise<void> storage::sync_payloads(const std::vector<allocation*>& dirty) {
    if (dirty.empty()) co_return;
    failure_point("data-sync");
    metrics::timer elapsed(metrics::data_sync);
#ifdef _WIN32
    checked_file(FlushFileBuffers(data));
#else
    co_await io.fsync(data);
#endif
    elapsed.finish();
    // Writers may have appended more data during the sync. Only mark the
    // allocations that were already complete at the boundary as clean.
    for (auto pin:dirty) pin->dirty=false;
    co_return;
}

promise<void> storage::sync_generation() {
    std::vector<allocation*> dirty;
    for (const auto& key:saving_keys) {
        auto row=rows.find(key);
        if (row==rows.end()) continue;
        const auto& chunks=row->second.chunks;
        for (size_t i=0;i<chunks.size();++i) {
            const auto& part=chunks[i];
            if (part.pin && part.pin->dirty) dirty.push_back(part.pin.get());
        }
    }
    // The live row or its first replacement in held pins each pointer.
    co_await sync_payloads(dirty);
}

promise<void> storage::checkpoint(bool rotating) {
    metrics::timer elapsed(metrics::snapshot);
    const auto start=metrics::enabled?metrics::now_us():0;
    if (metrics::enabled) ++metrics::snapshot_start.calls;
    // The size maintained at commit time lets us stream the original single
    // frame, including the checksum, without copying a second full snapshot.
    const auto seq=sequence;
    const auto previous=generations;
    // Include the predecessor sequence in the checksummed delta payload.
    // Avoid walking the changed set for high-churn full replacements.
    uint64_t bytes=index_bytes;
    if (rotating && saved_sequence && generations<max_deltas && changed_keys.size()*4<rows.size()*3) {
        uint64_t estimate=8;
        for (const auto& key:changed_keys) {
            auto row=rows.find(key);
            estimate+=row==rows.end()?16+key.size():row->second.encoded_size;
        }
        if (estimate+delta_bytes<index_bytes) bytes=estimate;
    }
    const bool delta=bytes<index_bytes;
    const auto size=bytes+32;
    freezing.emplace();
    freezing->delta=delta;
    changed_keys.swap(saving_keys);
    const auto since=std::exchange(dirty_since,0);
    if (periodic() && rotating) {
        held.swap(saving_held);
        co_await sync_generation();
    }
#if defined(FASRITE_TEST) && !defined(_WIN32)
    if (periodic() && rotating && !stopping().is_cancellation_requested()) co_await pause_save(io,"frozen");
#endif
    string block;
    number(block,bytes);
    number(block,~bytes);
    number(block,seq);
    if (delta) number(block,saved_sequence);
    uint64_t crc=0,written=0;
    const auto next=directory+"metadata.next";
#ifdef _WIN32
    {
        local_file file(open_file(next,CREATE_ALWAYS));
        uint64_t offset=0;
#else
    auto fd=co_await io.open(next,O_CREAT | O_TRUNC | O_WRONLY | O_CLOEXEC,0600);
    try {
#endif
        for (;;) {
            metrics::timer encoding(metrics::snapshot_encode);
            auto last=encode_piece(block);
            encoding.finish(block.size());
            metrics::timer checksum(metrics::snapshot_crc);
            crc=crc64(block,crc);
            checksum.finish(block.size());
            if (last) {
                number(block,crc);
                freezing.reset();
            }
            const auto block_size=block.size();
            written+=block_size;
            if (rotating) failure_point("checkpoint-write");
#ifdef _WIN32
            co_await save(file.handle,std::move(block),offset,false,last);
#else
            co_await save(io,fd,std::move(block),false,last);
#endif
            if (last) break;
#if defined(FASRITE_TEST) && !defined(_WIN32)
            if (rotating && std::getenv("FASRITE_TRACE_STREAM") && written==block_size)
                co_await stream_event(io,"slice");
#endif
            block.clear();
        }
    }
#ifndef _WIN32
    catch (...) {
        ::close(fd);
        throw;
    }
    co_await io.close(fd);
#endif
    if (written!=size) throw std::runtime_error("Inconsistent checkpoint length");
#if defined(FASRITE_TEST) && !defined(_WIN32)
    if (periodic() && rotating && !stopping().is_cancellation_requested()) co_await pause_save(io,"ready");
#endif
    if (rotating) cut_power("snapshot-ready");
    metrics::timer publication(metrics::snapshot_publish);
    if (delta) {
        cut_power("delta-ready");
        co_await publish(generation_name(previous+1));
        cut_power("delta-installed");
        co_await publish_head(seq,previous+1);
        cut_power("delta-published");
        ++generations;
        delta_bytes+=size;
        if (metrics::enabled) {
            ++metrics::snapshot_delta.calls;
            metrics::snapshot_delta.bytes+=size;
        }
    } else {
        if (rotating && previous) cut_power("merge-ready");
        co_await publish("metadata.snapshot");
        if (previous || (!rotating && seq)) {
            if (rotating) cut_power("merge-published");
            // Startup can also see a synced delta not yet named by the head.
            co_await retire(rotating?previous:max_deltas);
            if (metrics::enabled && previous) {
                ++metrics::snapshot_merge.calls;
                metrics::snapshot_merge.bytes+=size;
            }
        }
        generations=0;
        delta_bytes=0;
    }
    if (metrics::enabled && rotating) {
        if (periodic()) metrics::pending-=seq-saved_sequence;
        metrics::saved(saved_sequence,seq,saving_keys.size(),size,since,start,delta);
    }
    saving_keys.clear();
    saving_held.clear();
    saved_sequence=seq;
    publishing=false;
    publication.finish();
    elapsed.finish(size);
    co_return;
}

// A shared page may outlive its row through snapshots, copies and active reads.
// Charge logical payload bytes on the I/O dispatcher until its last slice dies.
struct memory_payload {
    std::shared_ptr<const string> page;
    std::shared_ptr<uint64_t> remaining;
    uint64_t charged=0;

    void reserve(size_t size) {
        if (!remaining) return;
        if (size>*remaining) throw http_error{409,"MemoryExtentStoreAtSizeLimit"};
        *remaining-=size;
        charged+=size;
    }
    void release(size_t size) {
        if (!charged) return;
        const auto count=std::min<uint64_t>(size,charged);
        *remaining+=count;
        charged-=count;
    }
    ~memory_payload() {
        if (remaining) *remaining+=charged;
    }
};

static std::shared_ptr<const string> retain_payload(std::shared_ptr<memory_payload>& owner,
        const std::shared_ptr<uint64_t>& remaining,std::shared_ptr<const string> page,size_t bytes) {
    if (!remaining) return page;
    owner=std::make_shared<memory_payload>();
    owner->page=std::move(page);
    owner->remaining=remaining;
    owner->reserve(bytes);
    return {owner,owner->page.get()};
}

promise<void> storage::append(record& row, string_view bytes,const bool* cancel) {
    if (bytes.empty()) co_return;
    if (periodic() && (retrying || failed)) throw http_error{503,"ServerBusy"};
    row.size += bytes.size();
    if (directory.empty()) {
        metrics::timer elapsed(metrics::copy);
        std::shared_ptr<memory_payload> owner;
        auto payload=retain_payload(owner,remaining_bytes,std::make_shared<string>(bytes),bytes.size());
        row.chunks.push_back({std::move(payload),0,bytes.size()});
        if (metrics::enabled) ++metrics::allocations.calls;
        elapsed.finish(bytes.size());
        co_return;
    }
    // Reserve before suspension. Other requests can write disjoint offsets concurrently.
    while (!bytes.empty()) {
        uint64_t pos=tail, length=bytes.size();
        if (!available->empty()) {
            auto block=available->extract(available->begin());
            pos=block.key();
            length=std::min(length,block.mapped()-pos);
            if (metrics::enabled) {
                ++metrics::reused.calls;
                metrics::reused.bytes+=length;
            }
            block.key()+=length;
            if (block.key()<block.mapped()) available->insert(std::move(block));
        } else tail+=length;
        if (row.chunks.private_tail() && row.chunks.back().pin && row.chunks.back().pin.unique()
            && row.chunks.back().pin->end==pos && row.chunks.back().offset+row.chunks.back().size==pos) {
            row.chunks.extend(length);
            row.chunks.back().pin->end+=length;
        } else row.chunks.push_back({nullptr,pos,length,std::make_shared<allocation>(available,pos,pos+length)});
        row.chunks.back().pin->dirty=true;
        while (length) {
            if (cancel && *cancel) co_return;
            failure_point("write");
            metrics::timer elapsed(metrics::write);
#ifdef _WIN32
            auto chunk=std::as_bytes(std::span(bytes.data(),std::min<uint64_t>(65536,length)));
            auto n=co_await cardio::iocps::write(io.port,data,chunk,pos);
            if (!n) throw std::runtime_error("Short extent write");
#else
            auto chunk=std::as_bytes(std::span(bytes.data(),static_cast<size_t>(std::min<uint64_t>(128*1024,length))));
            auto n=co_await io.write(data,chunk,pos);
            if (!n) throw std::runtime_error("Short extent transfer");
#endif
            elapsed.finish(n);
            pos += n;
            length -= n;
            bytes.remove_prefix(n);
        }
    }
}

// All in-flight operations borrow their slot. A cancellation request stops
// further submissions, including short I/O retries. Wait for actual native
// completions before recycling memory or releasing any file offsets.
struct transfer_slot {
    string buffer;
    size_t part{};
    record payload;
    std::optional<promise<void>> operation;
    promise<void> finish() {
        if (!operation) co_return;
        auto pending=std::move(*operation);
        operation.reset();
        co_await pending;
    }
};

static promise<void> drain_slots(std::vector<transfer_slot>& slots) {
    for (auto& slot:slots) {
        try { co_await slot.finish(); }
        catch (...) { /* Preserve the original transfer error. */ }
    }
}

static void join(record& row,record& piece) {
    row.size+=piece.size;
    for (size_t i=0;i<piece.chunks.size();++i) {
        const auto& part=piece.chunks[i];
        if (!row.chunks.empty()) {
            auto& back=row.chunks.back();
            if (row.chunks.private_tail() && back.pin && back.pin.unique() && part.pin && part.pin.unique() &&
                back.pin->end==part.pin->first && back.offset+back.size==part.offset) {
                back.pin->end=part.pin->end;
                row.chunks.extend(part.size);
                part.pin->pool.reset(); // Ownership moved into the preceding allocation.
                continue;
            }
        }
        row.chunks.push_back(part);
    }
    piece.chunks={};
    piece.size=0;
}

bool storage::embed(record& row,string& bytes) const {
    if (directory.empty() || bytes.size()>inline_limit) return false;
    row.size=bytes.size();
    if (row.size) row.chunks.push_back({keep_body(std::move(bytes)),0,row.size});
    return true;
}

promise<void> storage::upload(record& row,body_reader& in,bool allow_inline,const observer& consume,string_view length) {
    string_view first;
    if (allow_inline && !directory.empty()) {
        string prefix;
        for (;;) {
            first=co_await in.next();
            if (first.empty()) {
                embed(row,prefix);
                co_return;
            }
            if (first.size()>inline_limit-prefix.size()) break;
            if (auto pending=consume(first)) co_await *pending;
            prefix.append(first);
        }
        // The reader owns first until the next read. Flush only a split prefix.
        if (!prefix.empty()) co_await append(row,prefix);
    }
    if (directory.empty() || buffers==1) {
        // A known-size write must not strand capacity in two half-finished
        // uploads. Transfer its reservation to each retained page as it arrives.
        memory_payload reservation{nullptr,remaining_bytes};
        if (remaining_bytes && !length.empty()) {
            uint64_t size{};
            auto end=length.data()+length.size();
            auto parsed=std::from_chars(length.data(),end,size);
            if (parsed.ec!=std::errc{} || parsed.ptr!=end) throw http_error{400,"InvalidHeaderValue"};
            reservation.reserve(size);
        }
        std::shared_ptr<memory_payload> retained;
        for (;;) {
            auto part=std::exchange(first,{});
            if (part.empty()) part=co_await in.next();
            if (part.empty()) co_return;
            if (auto pending=consume(part)) co_await *pending;
            reservation.release(part.size());
            if (directory.empty() && in.retain) {
                if (auto page=in.retain()) {
                    const auto offset=static_cast<size_t>(part.data()-page->data());
                    if (!row.chunks.empty() && row.chunks.back().memory==page &&
                        row.chunks.back().offset+row.chunks.back().size==offset) {
                        if (retained) retained->reserve(part.size());
                        row.chunks.extend(part.size());
                    } else {
                        auto owned=retain_payload(retained,remaining_bytes,std::move(page),part.size());
                        row.chunks.push_back({std::move(owned),offset,part.size()});
                    }
                    row.size+=part.size();
                    continue;
                }
            }
            co_await append(row,part);
        }
    }
    // One buffer belongs to the HTTP reader. The remaining buffers are writes.
    std::vector<transfer_slot> slots(buffers-1);
    size_t head=0,count=0;
    bool cancel=false;
    std::exception_ptr failure;
    try {
        for (;;) {
            auto part=std::exchange(first,{});
            if (part.empty()) part=co_await in.next();
            if (!part.empty()) {
                if (auto pending=consume(part)) co_await *pending;
            }
            if (count==slots.size() || part.empty()) {
                do {
                    if (!count) break;
                    auto& slot=slots[head];
                    co_await slot.finish();
                    join(row,slot.payload);
                    head=(head+1)%slots.size();
                    --count;
                } while (part.empty());
            }
            if (part.empty()) break;
            auto& slot=slots[(head+count)%slots.size()];
            auto size=part.size();
            size_t offset=0;
            if (in.take) offset=in.take(slot.buffer);
            else slot.buffer.assign(part);
            slot.operation.emplace(append(slot.payload,string_view(slot.buffer).substr(offset,size),&cancel));
            ++count;
        }
    } catch (...) { failure=std::current_exception(); }
    if (failure) {
        cancel=true;
        co_await drain_slots(slots);
        std::rethrow_exception(failure);
    }
    co_return;
}

promise<void> storage::read_at(std::span<char> dest,uint64_t offset,const bool& cancel,
        metrics::download* trace,size_t part) {
    while (!dest.empty() && !cancel) {
        metrics::timer elapsed(metrics::read);
#ifdef _WIN32
        auto n=co_await cardio::iocps::read(io.port,data,std::as_writable_bytes(dest),offset);
        if (!n) throw std::runtime_error("Short extent read");
#else
        auto n=co_await io.read(data,std::as_writable_bytes(dest),offset);
        if (!n) throw std::runtime_error("Short extent transfer");
#ifdef FASRITE_MEMCHECK
        VALGRIND_MAKE_MEM_DEFINED_IF_ADDRESSABLE(dest.data(),n);
#endif
#endif
        elapsed.finish(n);
        offset+=n;
        dest=dest.subspan(n);
    }
    if (trace) trace->parts[part].ready=trace->now();
    co_return;
}

#if defined(FASRITE_TEST) && !defined(_WIN32)
static promise<void> stream_event(io_engine& io,string_view event) {
    auto selected=std::getenv("FASRITE_TRACE_STREAM");
    if (!selected) co_return;
    std::cout<<event<<std::endl;
    if (event==selected) {
        std::array<std::byte,1> ack{};
        if (!(co_await io.read(STDIN_FILENO,ack))) throw std::runtime_error("Observer exited");
    }
    co_return;
}
#endif

promise<void> storage::send(const record& row,response_writer& out) {
    std::vector<transfer_slot> slots;
    metrics::download trace;
    bool cancel=false;
    std::exception_ptr failure;
#if defined(FASRITE_TEST) && !defined(_WIN32)
    bool started=false;
    co_await stream_event(io,"before");
#endif
    try {
        for (size_t index=0;index<row.chunks.size();) {
            const auto& chunk=row.chunks[index++];
            if (chunk.offset==extent::hole) {
                static constexpr char zeros[65536]{};
                for (uint64_t left=chunk.size;left;) {
                    auto n=std::min<uint64_t>(left,sizeof(zeros));
                    co_await out.write(string_view(zeros,n));
                    left-=n;
                }
            } else if (chunk.memory) {
                std::array<string_view,response_writer::batch_size> parts;
                parts[0]=string_view(*chunk.memory).substr(chunk.offset,chunk.size);
                size_t count=1;
                while (out.gather && count<parts.size() && index<row.chunks.size() && row.chunks[index].memory) {
                    const auto& next=row.chunks[index++];
                    parts[count++]=string_view(*next.memory).substr(next.offset,next.size);
                }
                if (count>1) co_await out.gather(std::span(parts).first(count));
                else co_await out.write(parts[0]);
            } else {
                if (slots.empty()) slots.resize(buffers);
                // The record pins each allocation until all reads drain. Coalesce
                // adjacent file ranges for this response only, keeping the pins
                // independent. Inline bytes and sparse holes end the window.
                constexpr uint64_t read_limit=256*1024;
                uint64_t offset=chunk.offset,left=chunk.size;
                size_t head=0,count=0;
                for (;;) {
                    while (count<slots.size()) {
                        while (left<read_limit && index<row.chunks.size()) {
                            const auto& next=row.chunks[index];
                            if (next.memory || next.offset==extent::hole) break;
                            if (left && offset+left!=next.offset) break;
                            if (!left) offset=next.offset;
                            left+=next.size;
                            ++index;
                        }
                        if (!left) break;
                        auto& slot=slots[(head+count)%slots.size()];
                        slot.buffer.resize(std::min(read_limit,left));
                        if (metrics::enabled) {
                            if (trace.count==0) trace.start=std::chrono::steady_clock::now();
                            slot.part=trace.count++;
                            if (slot.part<512) trace.parts.push_back({slot.buffer.size(),trace.now()});
                        }
                        slot.operation.emplace(read_at(std::span(slot.buffer),offset,cancel,
                            slot.part<trace.parts.size()?&trace:nullptr,slot.part));
                        offset+=slot.buffer.size();
                        left-=slot.buffer.size();
                        ++count;
                    }
                    if (!count) break;
                    auto& slot=slots[head];
                    co_await slot.finish();
                    if (slot.part<trace.parts.size()) trace.parts[slot.part].sending=trace.now();
                    co_await out.write(slot.buffer);
                    if (slot.part<trace.parts.size()) trace.parts[slot.part].sent=trace.now();
#if defined(FASRITE_TEST) && !defined(_WIN32)
                    if (!started) {
                        started=true;
                        co_await stream_event(io,"during");
                    }
#endif
                    head=(head+1)%slots.size();
                    --count;
                }
            }
        }
    } catch (...) { failure=std::current_exception(); }
    if (failure) {
        cancel=true;
#if defined(FASRITE_TEST) && !defined(_WIN32)
        co_await stream_event(io,"aborted");
#endif
        co_await drain_slots(slots);
    }
#if defined(FASRITE_TEST) && !defined(_WIN32)
    else co_await stream_event(io,"complete");
    co_await stream_event(io,"drained");
#endif
    if (failure) std::rethrow_exception(failure);
    if (trace.count) trace.publish();
    co_return;
}

// Pack the inline bytes in one write. Larger intervening appends stay in
// place. The caller journals the replacement only after syncing its pins.
promise<void> storage::spill_append(record& row) {
    string bytes;
    bytes.reserve(row.chunks.inline_size());
    for (size_t i=0;i<row.chunks.size();++i) {
        const auto& part=row.chunks[i];
        if (part.memory) bytes.append(*part.memory,part.offset,part.size);
    }
    record disk;
    co_await append(disk,bytes);
    cut_power("append-written");
    extent_list packed;
    uint64_t used=0;
    for (size_t first=0;first<row.chunks.size();) {
        const auto memory=bool(row.chunks[first].memory);
        size_t end=first+1;
        while (end<row.chunks.size() && bool(row.chunks[end].memory)==memory) ++end;
        const auto offset=row.chunks.offset(first);
        const auto size=row.chunks.offset(end)-offset;
        if (memory) {
            packed.append(disk.chunks.range(used,size));
            used+=size;
        } else packed.append(row.chunks.range(offset,size));
        first=end;
    }
    row.chunks=std::move(packed);
}

// Swapping the same batch twice restores both the index and the batch.
// No coroutine may suspend between staging and undo. Concurrent HTTP reads
// always see the previously published state during journal and data I/O.
static void exchange_rows(storage& store,changes& batch) {
    for (auto& [key,value]:batch) {
        auto it=store.rows.find(key);
        if (key.starts_with("b/")) {
            if (it!=store.rows.end()) index_tags(store,key,it->second,false);
            if (value) index_tags(store,key,*value,true);
        }
        if (it==store.rows.end()) {
            if (value) store.rows.emplace(key,std::move(*value));
            value.reset();
        } else if (value) {
            std::swap(*value,it->second);
        } else {
            value.emplace(std::move(it->second));
            store.rows.erase(it);
        }
    }
}

bool storage::set_limit(uint64_t bytes) {
    if (!directory.empty() || bytes<memory_size) return false;
    memory_limit=bytes;
    return true;
}

void storage::account_payload(const changes& batch) {
    // First release all replaced lengths. This makes the result independent
    // of key ordering and lets one transaction move a payload at capacity.
    auto next=memory_size;
    for (auto& [key,value]:batch)
        if (auto old=rows.find(key);old!=rows.end()) next-=old->second.size;
    for (auto& [key,value]:batch) {
        if (!value) continue;
        if (value->size>memory_limit-next) throw http_error{413,"MemoryLimitExceeded"};
        next+=value->size;
    }
    memory_size=next;
}

struct storage::transaction {
    std::function<void(changes&)> prepare;
    const append_delta* delta;
    metrics::timer wait{metrics::lock_wait};
    cardio::promise_source<void> done{};
    std::exception_ptr error{};
};

promise<void> storage::transact(std::function<void(changes&)> prepare,const append_delta* delta) {
    if (periodic() && (retrying || failed)) throw http_error{503,"ServerBusy"};
    if (failed) throw std::runtime_error("Storage needs recovery");
    transaction tx{std::move(prepare),delta};
    auto completion=tx.done.get_promise();
    // drain() removes the entry before completing the suspended coroutine.
    // cppcheck-suppress danglingLifetime
    waiting.push_back(&tx);
    if (!running) {
        running=true;
        cardio::fire_and_forget(drain());
    }
    co_await completion;
}

promise<void> storage::drain() {
    // The first arrival starts I/O immediately. Only requests already queued
    // behind that I/O can share the next sync; no timer delays lone requests.
    std::vector<transaction*> group;
    using clock=std::chrono::steady_clock;
    using namespace std::chrono_literals;
    auto sync_time=clock::duration::zero();
    while (!waiting.empty()) {
        try {
            group.clear();
            const bool disk=!directory.empty();
            const bool journaled=disk && !periodic();
            if (failed) throw std::runtime_error("Storage needs recovery");
            metrics::timer build(metrics::commit_build);
            const size_t limit=policy==durability::group && disk?64:1;
            std::vector<changes> updates;
            std::vector<allocation*> dirty;
            bool spilled=false;
            string log;
            const auto queued=waiting.size();
            const auto start=clock::now();
            // Spend at most a third of the previous write/sync under load.
            // Never wait for arrivals or postpone a lone transaction.
            const auto budget=limit>1 && queued>=16?
                std::clamp<clock::duration>(sync_time/3,1ms,4ms):1ms;
            const auto deadline=start+budget;
            bool expired=false;
            auto more=[&] {
                if (limit>1 || metrics::enabled) expired=clock::now()>=deadline;
                return !waiting.empty() && group.size()<limit && log.size()<(1U<<20) && !expired;
            };
            do {
                auto* tx=waiting.front();
                group.push_back(tx);
                waiting.pop_front();
                tx->wait.finish();
                changes batch;
                try {
                    tx->prepare(batch);
                    if (!disk) account_payload(batch);
                } catch (const http_error&) {
                    tx->error=std::current_exception();
                    continue;
                }
                if (batch.empty()) continue;
                if (disk) {
                    bool packed=false;
                    if (tx->delta && batch.size()==1 && batch.begin()->first==tx->delta->key) {
                        auto& row=*batch.begin()->second;
                        const auto bytes=row.chunks.inline_size();
                        if (bytes>append_limit || (bytes && journal_body::live>body_budget)) {
                            // Even under group commit, reads during the extent write
                            // must only observe the last synchronized generation.
                            if (limit>1) for (auto it=updates.rbegin();it!=updates.rend();++it)
                                exchange_rows(*this,*it);
                            co_await spill_append(row);
                            if (limit>1) for (auto& staged:updates) exchange_rows(*this,staged);
                            packed=spilled=true;
                        }
                    }
                    string payload;
                    for (auto& [key,row]:batch) {
                        auto old=rows.find(key);
                        if (old!=rows.end()) index_bytes-=old->second.encoded_size;
                        if (!journaled) {
                            if (row) index_bytes+=row->encoded_size=full_size(key,*row);
                            continue;
                        }
                        if (!row) {
                            encode(payload,key,nullptr);
                            continue;
                        }
                        metrics::timer encoding(metrics::journal_encode);
                        auto before=payload.size();
                        size_t retained=0;
                        if (old!=rows.end()) {
                            const auto& base=old->second;
                            const auto d=tx->delta;
                            // The base includes earlier transactions staged in this group.
                            const bool appending=!packed && d && d->base==&base && d->key==key &&
                                base.size+d->bytes==row->size &&
                                base.chunks.size()+d->extents==row->chunks.size();
                            retained=appending?base.chunks.size():row->chunks.shared_prefix(base.chunks);
                        }
                        encode_update(payload,key,*row,old==rows.end()?nullptr:&old->second,retained);
                        encoding.finish(payload.size()-before);
                        index_bytes+=row->encoded_size;
                        // Shared leading leaves were pinned by the previous transaction.
                        for (size_t i=retained;i<row->chunks.size();++i) {
                            const auto& part=row->chunks[i];
                            if (part.pin && part.pin->dirty) dirty.push_back(part.pin.get());
                        }
                    }
                    ++sequence;
                    if (journaled) log+=frame(sequence,payload);
                }
                updates.push_back(std::move(batch));
                if (limit>1) exchange_rows(*this,updates.back());
            } while (more());

            if (limit>1) for (auto it=updates.rbegin();it!=updates.rend();++it) exchange_rows(*this,*it);
            if (journaled && !updates.empty()) {
                build.finish(log.size());
                if (metrics::enabled) metrics::group(queued,updates.size(),log.size(),
                    std::chrono::duration_cast<std::chrono::nanoseconds>(std::chrono::steady_clock::now()-start).count(),
                    waiting.empty(),group.size()>=limit,log.size()>=(1U<<20),expired);
                // Each batch pins even intermediate payloads until sync. Only
                // these allocations can be marked clean after this fsync.
                if (!dirty.empty()) co_await sync_payloads(dirty);
                if (spilled) cut_power("append-synced");
                journal_count+=updates.size();
                journal_bytes+=log.size();
                const auto before_sync=clock::now();
#ifdef _WIN32
                co_await save(journal,std::move(log),journal_offset,true);
#else
                co_await save(io,journal,std::move(log),true);
#endif
                sync_time=clock::now()-before_sync;
                if (spilled) cut_power("append-committed");
            }
            if (metrics::enabled && disk && !updates.empty()) {
                metrics::transactions.calls+=updates.size();
                if (periodic()) metrics::pending+=updates.size();
                if (!dirty_since) dirty_since=metrics::now_us();
            }
            for (auto& batch:updates) {
                exchange_rows(*this,batch);
                if (disk) for (auto& [key,old]:batch) {
                    const bool first=changed_keys.insert(key).second;
                    // The writer may already have encoded this key. Its disk
                    // ranges still belong to the generation being published.
                    if (first && periodic() && old && old->chunks.inline_size()<old->size) {
                        held.emplace(key,old->chunks);
                        if (metrics::enabled) {
                            ++metrics::retained.calls;
                            metrics::retained.bytes+=old->size-old->chunks.inline_size();
                        }
                    }
                    if (freezing && (!freezing->cursor || key>*freezing->cursor) &&
                        (!freezing->delta || saving_keys.contains(key)))
                        freezing->originals.try_emplace(key,std::move(old));
                }
            }
            uint64_t threshold=512;
#ifdef FASRITE_TEST
            if (std::getenv("FASRITE_CUT_AT")) threshold=3;
#endif
            if (journaled && (journal_count>=threshold || journal_bytes>=(4U<<20))) {
                // The second journal is unavailable only if another entire
                // generation filled before the preceding snapshot completed.
                if (rotation) co_await *rotation;
                rotation.emplace(rotate());
            }
        } catch (...) {
            // Never append after an uncertain or partial transaction.
            failed=true;
            auto failure=std::current_exception();
            for (auto tx:group) tx->done.reject(failure);
            while (!waiting.empty()) {
                auto tx=waiting.front();
                waiting.pop_front();
                tx->done.reject(failure);
            }
            break;
        }
        for (auto tx:group) {
            if (tx->error) tx->done.reject(tx->error);
            else tx->done.resolve();
        }
    }
    running=false;
}
} // namespace fasrite
