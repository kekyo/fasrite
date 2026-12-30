/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include <cardio.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>
#include <algorithm>
#include <charconv>
#include <cctype>
#include <chrono>
#include <ctime>
#include <iostream>
#include <memory>
#include <string>
#include <string_view>
#include <system_error>
#include <vector>

namespace {
using namespace std;
using cardio::promise;
using timer=chrono::steady_clock;

int complete(cardio::io_uring_completion event) {
    if (event.result<0) throw system_error(-event.result,generic_category());
    return event.result;
}

size_t number(string_view input) {
    size_t n{};
    auto end=input.data()+input.size();
    auto result=from_chars(input.data(),end,n);
    if (result.ec!=errc{} || result.ptr!=end) throw runtime_error("Invalid number");
    return n;
}

// This probe accepts only a single, length-delimited GET response per request.
void validate(string_view header,size_t bytes) {
    if (!header.starts_with("HTTP/1.1 200 ")) throw runtime_error("Expected 200 OK");
    bool found=false;
    for (;;) {
        auto end=header.find("\r\n");
        if (end==string_view::npos) break;
        auto line=header.substr(0,end);
        header.remove_prefix(end+2);
        auto colon=line.find(':');
        if (colon==string_view::npos) continue;
        string field(line.substr(0,colon));
        for (auto& c:field) c=static_cast<char>(tolower(static_cast<unsigned char>(c)));
        if (field=="transfer-encoding") throw runtime_error("Unexpected transfer encoding");
        if (field!="content-length") continue;
        line.remove_prefix(colon+1);
        if (found || number(line.substr(line.find_first_not_of(" \t")))!=bytes)
            throw runtime_error("Unexpected content length");
        found=true;
    }
    if (!found) throw runtime_error("Missing content length");
}

struct probe {
    cardio::io_uring& ring;
    int fd=::socket(AF_INET,SOCK_STREAM|SOCK_CLOEXEC,0);
    string buffer=string(256*1024,'\0');
    size_t sends{},receives{};
    vector<double> times,first;

    explicit probe(cardio::io_uring& io):ring(io) {
        if (fd<0) throw system_error(errno,generic_category());
    }
    probe(const probe&)=delete;
    ~probe() { ::close(fd); }

    promise<void> run(int port,const string& request,size_t bytes,size_t count,size_t delay,bool warmup) {
        if (warmup) {
            sockaddr_in address{};
            address.sin_family=AF_INET;
            address.sin_port=htons(port);
            address.sin_addr.s_addr=htonl(INADDR_LOOPBACK);
            co_await ring.submit<int>([&](io_uring_sqe* sqe){
                io_uring_prep_connect(sqe,fd,reinterpret_cast<sockaddr*>(&address),sizeof(address));
            },complete);
        }
        sends=receives=0;
        times.reserve(count);
        for (size_t i=0;i<count;++i) {
            auto start=timer::now();
            string_view rest=request;
            while (!rest.empty()) {
                const int n=co_await ring.submit<int>([&](io_uring_sqe* sqe){
                    io_uring_prep_send(sqe,fd,rest.data(),rest.size(),MSG_NOSIGNAL);
                },complete);
                if (!n) throw runtime_error("Short GET request");
                ++sends;
                rest.remove_prefix(n);
            }
            string header;
            bool ready=false;
            size_t received=0;
            do {
                const int n=co_await ring.submit<int>([&](io_uring_sqe* sqe){
                    io_uring_prep_recv(sqe,fd,buffer.data(),buffer.size(),0);
                },complete);
                if (!n) throw runtime_error("Truncated GET response");
                ++receives;
                string_view data(buffer.data(),n);
                if (!ready) {
                    const size_t old=header.size();
                    header.append(data.substr(0,65536-old));
                    auto end=header.find("\r\n\r\n");
                    if (end==string::npos) {
                        if (header.size()==65536) throw runtime_error("Overlong GET header");
                        continue;
                    }
                    validate(string_view(header).substr(0,end+4),bytes);
                    data.remove_prefix(end+4-old);
                    ready=true;
                }
                if (data.size()>bytes-received) throw runtime_error("Overlong GET response");
                if (!warmup && !received && !data.empty())
                    first.push_back(chrono::duration<double,milli>(timer::now()-start).count());
                if (warmup && data.find_first_not_of('a')!=string_view::npos)
                    throw runtime_error("Unexpected GET contents");
                if (delay && !warmup && received/(1<<20)!=(received+data.size())/(1<<20))
                    co_await cardio::promises::delay(delay);
                received+=data.size();
            } while (!ready || received<bytes);
            if (!warmup) times.push_back(chrono::duration<double,milli>(timer::now()-start).count());
        }
    }
};
}

int main(int argc,char** argv) {
    try {
        if (argc!=6) throw runtime_error("Usage: get PORT BYTES CLIENTS REQUESTS DELAY_MS");
        const auto port=number(argv[1]),bytes=number(argv[2]),clients=number(argv[3]),
            count=number(argv[4]),delay=number(argv[5]);
        string path;
        if (!port || port>65535 || !clients || clients>512 || count<clients ||
            !getline(cin,path) || !path.starts_with('/') || path.find_first_of(" \r\n")!=string::npos)
            throw runtime_error("Invalid GET parameters");
        const auto request="GET "+path+" HTTP/1.1\r\nHost: 127.0.0.1:"+to_string(port)+
            "\r\nConnection: keep-alive\r\nAccept-Encoding: identity\r\n\r\n";
        cardio::dispatcher_host dispatcher;
        cardio::io_uring ring(1024);
        vector<unique_ptr<probe>> connections;
        for (size_t i=0;i<clients;++i) connections.push_back(make_unique<probe>(ring));
        auto phase=[&](bool warmup) {
            vector<promise<void>> pending;
            pending.reserve(clients);
            for (size_t i=0;i<clients;++i)
                pending.push_back(connections[i]->run(port,request,bytes,
                    warmup?3:count/clients+(i<count%clients),delay,warmup));
            dispatcher.park();
            for (auto& job:pending) if (!job.try_result()) throw runtime_error("Incomplete GET");
        };
        phase(true);
        // Reset server metrics after every connection has verified its warmups.
        cout<<"ready"<<endl;
        string command;
        if (!getline(cin,command) || command!="start") throw runtime_error("No start signal");
        auto cpu=clock();
        auto start=timer::now();
        phase(false);
        auto seconds=chrono::duration<double>(timer::now()-start).count();
        cout<<"{\"seconds\":"<<seconds<<",\"clientCpuSeconds\":"<<double(clock()-cpu)/CLOCKS_PER_SEC;
        size_t sends=0,receives=0,index=0;
        cout<<",\"latencies\":[";
        for (auto& client:connections) {
            sends+=client->sends;
            receives+=client->receives;
            for (auto ms:client->times) cout<<(index++?",":"")<<ms;
        }
        cout<<"],\"firstBodyMs\":[";
        index=0;
        for (const auto& client:connections)
            for (auto ms:client->first) cout<<(index++?",":"")<<ms;
        cout<<"],\"sends\":"<<sends<<",\"receives\":"<<receives<<"}"<<endl;
        return 0;
    } catch (const exception& error) {
        cerr<<error.what()<<'\n';
        return 1;
    }
}
