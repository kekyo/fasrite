/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

// Linux-only, deliberately overwrites pages referenced by a queued transfer.
// All files are private and unlinked before the first write.
#include <cardio.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <openssl/sha.h>
#include <sys/stat.h>
#include <unistd.h>
#include <algorithm>
#include <iostream>
#include <string>

using cardio::promise;
using std::string;

static int checked(int result) {
    if (result<0) throw std::system_error(errno,std::generic_category());
    return result;
}

struct descriptor {
    int fd;
    explicit descriptor(int value):fd(checked(value)) {}
    descriptor(const descriptor&)=delete;
    ~descriptor() { close(fd); }
};

static int temporary() {
    char name[]="build/splice-XXXXXX";
    descriptor file(mkstemp(name));
    checked(unlink(name));
    return checked(dup(file.fd));
}

static string digest(const string& bytes) {
    unsigned char hash[SHA256_DIGEST_LENGTH];
    if (!SHA256(reinterpret_cast<const unsigned char*>(bytes.data()),bytes.size(),hash))
        throw std::runtime_error("SHA256 failed");
    string result;
    constexpr auto digits="0123456789abcdef";
    for (auto x:hash) {
        result+=digits[x>>4];
        result+=digits[x&15];
    }
    return result;
}

static unsigned progress(cardio::io_uring_completion result) {
    if (result.result<0) throw std::system_error(-result.result,std::generic_category());
    if (!result.result) throw std::runtime_error("Transfer stalled");
    return result.result;
}

static promise<void> write_at(cardio::io_uring& io,int fd,std::string_view bytes,size_t offset) {
    while (!bytes.empty()) {
        auto n=co_await io.submit<unsigned>([&](io_uring_sqe* sqe){
            io_uring_prep_write(sqe,fd,bytes.data(),bytes.size(),offset);
        },progress);
        offset+=n;
        bytes.remove_prefix(n);
    }
}

static promise<void> move_pages(cardio::io_uring& io,bool async,int from,int to,bool source,size_t bytes) {
    size_t done=0;
    while (done<bytes) {
        if (async) {
            done+=co_await io.submit<unsigned>([&](io_uring_sqe* sqe) {
                io_uring_prep_splice(sqe,from,source?static_cast<int64_t>(done):-1,to,-1,bytes-done,0);
            },progress);
        } else {
            // The synchronous system call is a control for the io_uring path.
            loff_t offset=done;
            int n=checked(splice(from,source?&offset:nullptr,to,nullptr,bytes-done,0));
            if (!n) throw std::runtime_error("Short splice");
            done+=n;
        }
    }
}

static promise<void> probe(cardio::io_uring& io,bool async,char mode,bool partial) {
    descriptor file(temporary()),other(temporary());
    int ends[2];
    checked(pipe2(ends,O_CLOEXEC));
    descriptor input(ends[0]),output(ends[1]);
    auto capacity=checked(fcntl(input.fd,F_GETPIPE_SZ));
    // A single pipeful also fits in the empty loopback socket send queue.
    auto length=static_cast<size_t>(std::min(65536,capacity));
    descriptor listener(socket(AF_INET,SOCK_STREAM,0)),sender(socket(AF_INET,SOCK_STREAM,0));
    sockaddr_in address{};
    address.sin_family=AF_INET;
    address.sin_addr.s_addr=htonl(INADDR_LOOPBACK);
    auto addr=reinterpret_cast<sockaddr*>(&address);
    socklen_t size=sizeof(address);
    checked(bind(listener.fd,addr,size));
    checked(listen(listener.fd,1));
    checked(getsockname(listener.fd,addr,&size));
    checked(connect(sender.fd,addr,size));
    descriptor receiver(accept(listener.fd,nullptr,nullptr));

    string original(length,0),next(length,0),received(length,0);
    for (size_t i=0;i<length;++i) {
        // One ordinal per eight-byte record, complemented in generation B.
        original[i]=static_cast<char>(uint64_t(i/8) >> (8*(i%8)));
        next[i]=static_cast<char>(~original[i]);
    }
    co_await write_at(io,file.fd,original,0);
    if (mode=='A') {
        string copy(length,0);
        size_t done=0;
        while (done<length)
            done+=co_await io.submit<unsigned>([&](io_uring_sqe* sqe) {
                io_uring_prep_read(sqe,file.fd,copy.data()+done,length-done,done);
            },progress);
        done=0;
        while (done<length)
            done+=co_await io.submit<unsigned>([&](io_uring_sqe* sqe) {
                io_uring_prep_send(sqe,sender.fd,copy.data()+done,length-done,MSG_NOSIGNAL);
            },progress);
    } else {
        co_await move_pages(io,async,file.fd,output.fd,true,length);
        if (mode!='B') co_await move_pages(io,async,input.fd,sender.fd,false,length);
    }
    const size_t begin=partial?length/4:0, bytes=partial?length/2:length;
    const auto replacement=std::string_view(next).substr(begin,bytes);
    // The program submits no receive until the overwrite is complete, except F.
    if (mode!='F')
        co_await write_at(io,mode=='E'?other.fd:file.fd,replacement,begin+(mode=='D'?length:0));
    size_t done=0;
    while (done<length)
        done+=co_await io.submit<unsigned>([&](io_uring_sqe* sqe) {
            if (mode=='B') io_uring_prep_read(sqe,input.fd,received.data()+done,length-done,-1);
            else io_uring_prep_recv(sqe,receiver.fd,received.data()+done,length-done,0);
        },progress);
    if (mode=='F') co_await write_at(io,file.fd,replacement,begin);
    size_t changed=0,unexpected=0;
    string ranges;
    for (size_t i=0;i<length;) {
        if (original[i]==received[i]) { ++i; continue; }
        auto start=i;
        while (i<length && original[i]!=received[i]) {
            if (i<begin || i>=begin+bytes || received[i]!=next[i]) ++unexpected;
            ++i;
        }
        if (!ranges.empty()) ranges+=',';
        ranges+=std::to_string(start)+"-"+std::to_string(i);
        changed+=i-start;
    }
    struct stat info{};
    checked(fstat(file.fd,&info));
    std::cout<<(async?"uring":"syscall")<<' '<<mode<<" inode="<<info.st_ino<<" size="<<done
        <<" write="<<begin<<'+'<<bytes<<" changed="<<changed<<" unexpected="<<unexpected
        <<" ranges="<<ranges<<" source="<<digest(original)<<" received="<<digest(received)<<std::endl;
    if (unexpected || (changed && mode!='B' && mode!='C'))
        throw std::runtime_error("Unexpected transfer corruption");
    co_return;
}

int main() {
    try {
        cardio::dispatcher_host host;
        cardio::io_uring io(16);
        for (bool async:{false,true}) for (bool partial:{false,true}) for (char mode:std::string_view("ABCDEF")) {
            auto test=probe(io,async,mode,partial);
            host.park();
            if (!test.try_result()) throw std::runtime_error("Incomplete probe");
        }
    } catch (const std::exception& error) {
        std::cerr<<error.what()<<'\n';
        return 1;
    }
}
