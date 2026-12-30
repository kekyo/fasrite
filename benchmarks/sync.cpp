/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */


#include <cardio.h>
#include <algorithm>
#include <array>
#include <charconv>
#include <chrono>
#include <cstdlib>
#include <fcntl.h>
#include <iostream>
#include <string>
#include <string_view>
#include <system_error>
#include <unistd.h>
#include <vector>

using cardio::promise;
using std::string;
using std::string_view;
using steady=std::chrono::steady_clock;
namespace fs=cardio::io_urings;

static unsigned option(const char* name,unsigned fallback,unsigned limit) {
    const auto value=std::getenv(name);
    if (!value) return fallback;
    auto end=value+string_view(value).size();
    unsigned parsed{};
    auto r=std::from_chars(value,end,parsed);
    if (r.ec!=std::errc{} || r.ptr!=end || !parsed || parsed>limit)
        throw std::invalid_argument(name);
    return parsed;
}

static void distribution(std::vector<double>& samples) {
    if (samples.empty()) {
        std::cout<<"null";
        return;
    }
    std::sort(samples.begin(),samples.end());
    auto at=[&](size_t p) { return samples[(samples.size()*p+99)/100-1]; };
    std::cout<<"{\"p50\":"<<at(50)<<",\"p95\":"<<at(95)<<",\"p99\":"<<at(99)<<"}";
}

static promise<void> write_all(cardio::io_uring& io,int fd,string_view content,uint64_t offset) {
    while (!content.empty()) {
        auto event=co_await fs::submit(io,[=](io_uring_sqe* sqe){
            io_uring_prep_write(sqe,fd,content.data(),content.size(),offset);
        });
        if (event.result<0) throw std::system_error(-event.result,std::generic_category());
        if (!event.result) throw std::runtime_error("Short write");
        offset+=event.result;
        content.remove_prefix(event.result);
    }
}

static promise<void> measure(cardio::io_uring& io,const string& path,string_view mode,
        string_view policy,unsigned bytes,unsigned count) {
    const bool sync=policy=="sync";
    const bool linked=policy=="linked";
    const bool current=mode=="current";
    int flags=O_CREAT|O_EXCL|O_RDWR|O_CLOEXEC;
    if (mode=="append") flags|=O_APPEND;
    if (sync) flags|=O_SYNC;
    string payload(bytes,'a');
    std::vector<double> writes,syncs,total;
    writes.reserve(count);
    syncs.reserve(count);
    total.reserve(count);
    // Only unlink the temporary file after a successful exclusive open.
    int fd=co_await fs::open(io,path,flags,0600);
    std::exception_ptr failure;
    try {
        const auto stride=(bytes+4095U)&~4095U;
        constexpr unsigned warmup=3;
        for (unsigned i=0;i<count+warmup;++i) {
            payload.front()=static_cast<char>(i);
            const auto start=steady::now();
            // Reuse one allocated range, append contiguously, or allocate a
            // new page-aligned range beyond EOF on every write.
            const auto offset=mode=="grow"?uint64_t(i)*stride:0;
            if (current) {
                auto remaining=std::as_bytes(std::span(payload));
                if (linked) co_await fs::write_all_and_sync(io,fd,remaining);
                else while (!remaining.empty()) {
                    auto n=co_await fs::write(io,fd,remaining);
                    if (!n) throw std::runtime_error("Stalled write");
                    remaining=remaining.subspan(n);
                }
            } else if (linked) {
                std::array<io_uring_sqe,2> entries{};
                io_uring_prep_write(&entries[0],fd,payload.data(),bytes,offset);
                io_uring_prep_fsync(&entries[1],fd,0);
                const auto results=co_await io.submit_linked(entries);
                if (results[0].result!=static_cast<int>(bytes) || results[1].result!=0)
                    throw std::runtime_error("Linked write="+std::to_string(results[0].result)+
                        " fsync="+std::to_string(results[1].result));
            } else co_await write_all(io,fd,payload,offset);
            const auto written=steady::now();
            if (!sync && !linked) co_await fs::fsync(io,fd,policy=="data"?IORING_FSYNC_DATASYNC:0);
            const auto done=steady::now();
            if (i<warmup) continue;
            using ms=std::chrono::duration<double,std::milli>;
            if (!linked) writes.push_back(ms(written-start).count());
            if (!sync && !linked) syncs.push_back(ms(done-written).count());
            total.push_back(ms(done-start).count());
        }
        struct statx info{};
        co_await fs::statx(io,fd,"",AT_EMPTY_PATH,STATX_SIZE,info);
        const uint64_t last=count+warmup-1;
        const auto length=bytes+last*(mode=="grow"?stride:mode=="overwrite"?0:bytes);
        if (info.stx_size!=length) throw std::runtime_error("Unexpected probe file length");
        string check(bytes,0);
        size_t pos=0;
        while (pos<bytes) {
            const auto result=co_await fs::submit(io,[&](io_uring_sqe* sqe){
                io_uring_prep_read(sqe,fd,check.data()+pos,bytes-pos,length-bytes+pos);
            });
            if (result.result<=0) throw std::runtime_error("Cannot verify last record");
            pos+=result.result;
        }
        if (check!=payload) throw std::runtime_error("Unexpected last record");
    } catch (...) { failure=std::current_exception(); }
    co_await fs::close(io,fd);
    co_await fs::unlink(io,path);
    if (failure) std::rethrow_exception(failure);
    std::cout<<"{\"mode\":\""<<mode<<"\",\"policy\":\""<<policy<<"\",\"bytes\":"<<bytes
        <<",\"count\":"<<count<<",\"writeMs\":";
    distribution(writes);
    std::cout<<",\"syncMs\":";
    distribution(syncs);
    std::cout<<",\"totalMs\":";
    distribution(total);
    std::cout<<"}"<<std::endl;
}

int main() {
    try {
        const auto bytes=option("SYNC_BYTES",1024,1U<<20);
        const auto count=option("SYNC_REQUESTS",128,100000);
        const auto dir=std::getenv("SYNC_DIR");
        const string path=string(dir?dir:"build")+"/fasrite-sync-"+std::to_string(getpid());
        cardio::dispatcher_host host;
        cardio::io_uring io(16);
        for (auto policy:{"fsync","data","sync","linked"}) {
            for (auto mode:{"overwrite","append","grow","current"}) {
                auto operation=measure(io,path,mode,policy,bytes,count);
                host.park();
                if (!operation.try_result()) throw std::runtime_error("Incomplete file operation");
            }
        }
    } catch (const std::exception& error) {
        std::cerr<<error.what()<<'\n';
        return 1;
    }
}
