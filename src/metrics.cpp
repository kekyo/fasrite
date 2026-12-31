/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include "metrics.h"
#include <utility>

namespace fasrite::metrics {
static std::string groups,idles,downloads,saves;
static counter dropped;

static void record(std::string& events,const std::string& event) {
    // A long-lived server may have no sampler attached.
    if (events.size()>=(4U<<20)) { ++dropped.calls; return; }
    if (!events.empty()) events+=',';
    events+=event;
}

uint64_t now_us() {
    return std::chrono::duration_cast<std::chrono::microseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
}

void saved(uint64_t from,uint64_t to,size_t keys,uint64_t bytes,uint64_t dirty,uint64_t start,bool delta) {
    record(saves,"{\"from\":"+std::to_string(from)+",\"to\":"+std::to_string(to)+
        ",\"keys\":"+std::to_string(keys)+",\"bytes\":"+std::to_string(bytes)+
        ",\"dirtyUs\":"+std::to_string(dirty)+",\"startUs\":"+std::to_string(start)+
        ",\"endUs\":"+std::to_string(now_us())+",\"delta\":"+(delta?"true":"false")+"}");
}

void group(size_t queued,size_t updates,size_t bytes,uint64_t ns,bool empty,bool count,bool volume,bool deadline) {
    std::string reasons;
    for (auto [hit,name]:{std::pair{empty,"empty"},{count,"count"},{volume,"bytes"},{deadline,"time"}}) {
        if (!hit) continue;
        if (!reasons.empty()) reasons+=',';
        reasons+='"';
        reasons+=name;
        reasons+='"';
    }
    record(groups,"{\"waiting\":"+std::to_string(queued)+",\"updates\":"+std::to_string(updates)+
        ",\"bytes\":"+std::to_string(bytes)+",\"buildNs\":"+std::to_string(ns)+",\"reasons\":["+reasons+"]}");
}

void idle(uint64_t id,uint64_t ms) {
    record(idles,"{\"connection\":"+std::to_string(id)+",\"idleMs\":"+std::to_string(ms)+"}");
}

void download::publish() const {
    std::string event="{\"count\":"+std::to_string(count)+",\"parts\":[";
    for (const auto& p:parts) {
        if (event.back()!= '[') event+=',';
        event+="["+std::to_string(p.bytes)+","+std::to_string(p.submitted)+","+
            std::to_string(p.ready)+","+std::to_string(p.sending)+","+std::to_string(p.sent)+"]";
    }
    record(downloads,event+"]}");
}

std::string sample() {
    std::string result="{";
    auto emit=[&](const char* name,counter& current) {
        const auto c=std::exchange(current,{});
        if (result.size()>1) result+=',';
        result+='"';
        result+=name;
        result+="\":{\"calls\":"+std::to_string(c.calls)+",\"bytes\":"+std::to_string(c.bytes)+
            ",\"ns\":"+std::to_string(c.ns)+",\"maxNs\":"+std::to_string(c.peak_ns)+"}";
    };
    emit("hash",hash);
    emit("hashHandoff",hash_handoff);
    result+=",\"hashJobs\":{\"active\":"+std::to_string(hash_active)+",\"peak\":"+
        std::to_string(std::exchange(hash_peak,hash_active))+",\"fallback\":"+
        std::to_string(std::exchange(hash_fallback,0))+"}";
    emit("upload",upload);
    emit("md5",md5);
    emit("crc64",crc);
    emit("copy",copy);
    emit("allocations",allocations);
    emit("receive",receive);
    emit("send",transmit);
    emit("gather",gather);
    emit("shortSend",short_send);
    emit("fileRead",read);
    emit("fileWrite",write);
    emit("commitBuild",commit_build);
    emit("metadataWrite",metadata_write);
    emit("lock",lock_wait);
    emit("dataSync",data_sync);
    emit("journalSync",journal_sync);
    emit("extentScan",extent_scan);
    emit("extentCopy",extent_copy);
    emit("extentAlloc",extent_alloc);
    emit("extentRefs",extent_refs);
    emit("extentAppend",extent_append);
    emit("journalEncode",journal_encode);
    emit("journalCompared",journal_compared);
    emit("journalCrc",journal_crc);
    emit("journalDelta",journal_delta);
    emit("blobScan",blob_scan);
    emit("tableScan",table_scan);
    emit("tagScan",tag_scan);
    emit("tagIndex",tag_index);
    emit("tableParse",table_parse);
    emit("tableRows",table_rows);
    emit("transactions",transactions);
    emit("checkpointDelta",snapshot_delta);
    emit("checkpointMerge",snapshot_merge);
    emit("checkpointStart",snapshot_start);
    emit("checkpointEncode",snapshot_encode);
    emit("checkpointCrc",snapshot_crc);
    emit("checkpointWrite",snapshot_write);
    emit("checkpointSync",snapshot_sync);
    emit("checkpointPublish",snapshot_publish);
    emit("checkpoint",snapshot);
    emit("saveFailures",save_failures);
    emit("reused",reused);
    emit("retained",retained);
    result+=",\"pending\":"+std::to_string(pending)+",\"saves\":["+saves+"]";
    saves.clear();
    emit("droppedEvents",dropped);
    result+=",\"groups\":["+groups+"],\"idleTimeouts\":["+idles+"],\"downloads\":["+downloads+"]}";
    downloads.clear();
    groups.clear();
    idles.clear();
    return result;
}
} // namespace fasrite::metrics
