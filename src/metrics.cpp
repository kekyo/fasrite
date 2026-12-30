#include "metrics.h"
#include <utility>

namespace fasrite::metrics {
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
    emit("transactions",transactions);
    emit("checkpointStart",snapshot_start);
    emit("checkpointEncode",snapshot_encode);
    emit("checkpointCrc",snapshot_crc);
    emit("checkpointWrite",snapshot_write);
    emit("checkpointSync",snapshot_sync);
    emit("checkpointPublish",snapshot_publish);
    emit("checkpoint",snapshot);
    return result+"}";
}
} // namespace fasrite::metrics
