/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#ifndef _WIN32
#include "linux_io.h"
#include <fcntl.h>
#include <sys/stat.h>
#include <uv.h>

namespace fasrite {
using cardio::promise;
namespace uring=cardio::io_urings;

static void check(int rc,const char* operation) {
    if (rc<0) throw std::system_error(-rc,std::generic_category(),operation);
}

// cardio owns its queue, so use a small short-lived queue to check both
// registration and submission before creating the production queue.
static void probe_kernel() {
    struct io_uring ring{};
    check(io_uring_queue_init(2,&ring,0),"io_uring_queue_init");
    std::unique_ptr<struct io_uring,decltype(&io_uring_queue_exit)> guard(&ring,io_uring_queue_exit);
    constexpr unsigned count=256;
    std::unique_ptr<io_uring_probe,decltype(&std::free)> probe(
        static_cast<io_uring_probe*>(std::calloc(1,sizeof(io_uring_probe)+count*sizeof(io_uring_probe_op))),std::free);
    if (!probe) throw std::bad_alloc();
    check(io_uring_register_probe(&ring,probe.get(),count),"io_uring_register_probe");
    for (auto op:{IORING_OP_ACCEPT,IORING_OP_RECV,IORING_OP_SEND,IORING_OP_SENDMSG,
        IORING_OP_OPENAT,IORING_OP_CLOSE,IORING_OP_READ,IORING_OP_WRITE,IORING_OP_FSYNC,
        IORING_OP_STATX,IORING_OP_MKDIRAT,IORING_OP_RENAMEAT,IORING_OP_UNLINKAT}) {
        if (!io_uring_opcode_supported(probe.get(),op)) check(-EOPNOTSUPP,"io_uring opcode");
    }
    io_uring_prep_nop(io_uring_get_sqe(&ring));
    check(io_uring_submit_and_wait(&ring,1),"io_uring_submit_and_wait");
}

// Exactly one cardio waiter drives the libuv completion fd. No periodic wakeups.
// Submitted requests always run to completion, even if a client disconnects.
// As with the ring, the storage pipeline retains its slots until that point.
struct file_loop {
    uv_loop_t loop{};
    bool running=false;
    file_loop() { check(uv_loop_init(&loop),"uv_loop_init"); }
    ~file_loop() {
        if (uv_loop_alive(&loop)) uv_run(&loop,UV_RUN_DEFAULT);
        uv_loop_close(&loop);
    }
    promise<void> pump() {
        running=true;
        // The first run arms the completion fd before it is observed by cardio.
        while (uv_run(&loop,UV_RUN_NOWAIT))
            co_await cardio::from_fd(uv_backend_fd(&loop),cardio::fd_event::read);
        running=false;
        co_return;
    }

    template<typename T,typename Start>
    promise<T> submit(Start start) {
        struct request {
            uv_fs_t fs{};
            cardio::promise_source<int64_t> done;
            ~request() { uv_fs_req_cleanup(&fs); }
        };
        auto op=std::make_unique<request>();
        op->fs.data=op.get();
        auto completion=op->done.get_promise();
        int rc=start(&loop,&op->fs,[](uv_fs_t* fs) {
            std::unique_ptr<request> finished(static_cast<request*>(fs->data));
            int64_t result=fs->result;
            if (result>=0 && fs->fs_type==UV_FS_FSTAT) result=fs->statbuf.st_size;
            finished->done.resolve(result);
        });
        check(rc,"uv_fs submit");
        op.release(); // The completion callback owns the request now.
        if (!running) cardio::fire_and_forget(pump());
        auto result=co_await completion;
        if (result<0) check(static_cast<int>(result),"uv_fs");
        co_return static_cast<T>(result);
    }
};

io_engine::io_engine(unsigned entries) {
    try {
        probe_kernel();
        try {
            ring.emplace(entries);
            description="io_uring";
        } catch (const std::system_error& error) {
            // Fragmented physical memory can prevent a large ring allocation
            // even after the small probe succeeds. Retry once at half size.
            if (entries!=1024 || error.code().value()!=ENOMEM) throw;
            ring.emplace(512);
            description="io_uring (512 entries after ENOMEM)";
        }
    } catch (const std::system_error& error) {
        const auto code=error.code().value();
        if (code!=EPERM && code!=ENOSYS && code!=EACCES && code!=EOPNOTSUPP && code!=EINVAL) throw;
        description=std::string("POSIX + libuv (")+error.what()+")";
        files=std::make_unique<file_loop>();
    }
}
io_engine::~io_engine()=default;

promise<void> io_engine::mkdir(const std::string& path,int mode) {
    if (ring) return uring::mkdir(*ring,path,mode);
    return files->submit<void>([&](auto l,auto r,auto cb){return uv_fs_mkdir(l,r,path.c_str(),mode,cb);});
}

promise<int> io_engine::open(const std::string& path,int flags,int mode) {
    if (ring) return uring::open(*ring,path,flags,mode);
    return files->submit<int>([&](auto l,auto r,auto cb){return uv_fs_open(l,r,path.c_str(),flags,mode,cb);});
}

promise<void> io_engine::close(int fd) {
    if (ring) return uring::close(*ring,fd);
    return files->submit<void>([&](auto l,auto r,auto cb){return uv_fs_close(l,r,fd,cb);});
}

promise<void> io_engine::fsync(int fd) {
    if (ring) return uring::fsync(*ring,fd);
    return files->submit<void>([&](auto l,auto r,auto cb){return uv_fs_fsync(l,r,fd,cb);});
}

promise<void> io_engine::rename(const std::string& from,const std::string& to) {
    if (ring) return uring::rename(*ring,from,to);
    return files->submit<void>([&](auto l,auto r,auto cb){return uv_fs_rename(l,r,from.c_str(),to.c_str(),cb);});
}

promise<void> io_engine::unlink(const std::string& path) {
    if (ring) return uring::unlink(*ring,path);
    return files->submit<void>([&](auto l,auto r,auto cb){return uv_fs_unlink(l,r,path.c_str(),cb);});
}

promise<uint64_t> io_engine::size(int fd) {
    if (!ring) co_return co_await files->submit<uint64_t>([&](auto l,auto r,auto cb){return uv_fs_fstat(l,r,fd,cb);});
    struct statx info{};
    co_await uring::statx(*ring,fd,"",AT_EMPTY_PATH,STATX_SIZE,info);
    co_return info.stx_size;
}

static size_t transferred(cardio::io_uring_completion event) {
    check(event.result,"extent transfer");
    return event.result;
}

promise<size_t> io_engine::write(int fd,std::span<const std::byte> bytes,int64_t offset) {
    if (ring) {
        if (offset==-1) return uring::write(*ring,fd,bytes);
        return ring->submit<size_t>([=](io_uring_sqe* sqe) {
            io_uring_prep_write(sqe,fd,bytes.data(),bytes.size(),offset);
        },transferred);
    }
    uv_buf_t buffer{const_cast<char*>(reinterpret_cast<const char*>(bytes.data())),bytes.size()};
    return files->submit<size_t>([&](auto l,auto r,auto cb){return uv_fs_write(l,r,fd,&buffer,1,offset,cb);});
}

promise<size_t> io_engine::read(int fd,std::span<std::byte> bytes,int64_t offset) {
    if (ring) {
        if (offset==-1) return uring::read(*ring,fd,bytes);
        return ring->submit<size_t>([=](io_uring_sqe* sqe) {
            io_uring_prep_read(sqe,fd,bytes.data(),bytes.size(),offset);
        },transferred);
    }
    uv_buf_t buffer{reinterpret_cast<char*>(bytes.data()),bytes.size()};
    return files->submit<size_t>([&](auto l,auto r,auto cb){return uv_fs_read(l,r,fd,&buffer,1,offset,cb);});
}
}
#endif
