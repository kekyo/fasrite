/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */


#include "storage.h"
#include "metrics.h"
#include <iostream>
#include <stdexcept>

using namespace fasrite;
using steady=std::chrono::steady_clock;

// Keep the old value live just as the store does until the new record commits.
static void run(size_t count) {
    constexpr size_t unit=512, iterations=10000;
    auto bytes=std::make_shared<string>(unit,'a');
    extent_list initial;
    for (size_t i=0;i<count;++i) initial.push_back({bytes,0,unit});
    const auto pins=bytes.use_count();
    metrics::extent_alloc=metrics::extent_refs=metrics::extent_copy={};
    const auto start=steady::now();
    for (size_t i=0;i<iterations;++i) {
        auto next=initial;
        next.push_back({bytes,0,unit});
        if (next.size()!=count+1 || next.offset(count)!=unit*count)
            throw std::runtime_error("Invalid append position");
    }
    const auto added=steady::now();
    if (initial.size()!=count || bytes.use_count()!=pins)
        throw std::runtime_error("Append modified the previous value");
    auto append=metrics::extent_copy.bytes;
    auto alloc=metrics::extent_alloc.calls;
    auto refs=metrics::extent_refs.calls;
    for (size_t i=0;i<iterations;++i) {
        const size_t pos=(i*7919%count)*unit+1;
        auto slice=initial.range(pos,unit-1);
        if (slice.size()!=1 || slice.front().offset!=1 || slice.front().size!=unit-1)
            throw std::runtime_error("Invalid slice");
    }
    const auto done=steady::now();
    if (bytes.use_count()!=pins) throw std::runtime_error("Range retained a reference");
    auto ns=[](auto elapsed){return std::chrono::duration<double,std::nano>(elapsed).count()/iterations;};
    std::cout<<"{\"extents\":"<<count<<",\"appendNs\":"<<ns(added-start)
        <<",\"lookupNs\":"<<ns(done-added)<<",\"copyBytes\":"<<append/iterations
        <<",\"indexNodes\":"<<alloc/iterations<<",\"copiedRefs\":"<<refs/iterations
        <<",\"retainedRefs\":"<<bytes.use_count()-pins<<"}\n";
}

int main() {
    metrics::enabled=true;
    for (size_t n:{1,63,64,65,128,1024,10000,50000}) run(n);
}
