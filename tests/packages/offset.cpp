/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include "storage.h"
#include <array>
#include <iostream>
#ifndef _WIN32
#include <fcntl.h>
#endif

using namespace fasrite;
static constexpr uint64_t position=(uint64_t{1}<<32)+123;

static promise<void> verify(io_engine& io) {
    std::array<std::byte,2> content{std::byte{1},std::byte{2}},received{},low{};
#ifdef _WIN32
    auto fd=CreateFileW(L"offset.test",GENERIC_READ|GENERIC_WRITE,0,nullptr,CREATE_NEW,
        FILE_FLAG_OVERLAPPED|FILE_FLAG_DELETE_ON_CLOSE,nullptr);
    if (fd==INVALID_HANDLE_VALUE) throw std::runtime_error("Cannot open test file");
    co_await cardio::iocps::write(io.port,fd,content,position);
    co_await cardio::iocps::read(io.port,fd,received,position);
    co_await cardio::iocps::read(io.port,fd,low,123);
    CloseHandle(fd);
#else
    auto fd=co_await io.open("offset.test",O_RDWR|O_CREAT|O_EXCL,0600);
    co_await io.unlink("offset.test");
    co_await io.write(fd,content,position);
    if ((co_await io.size(fd))!=position+2) throw std::runtime_error("Truncated file length");
    co_await io.read(fd,received,position);
    co_await io.read(fd,low,123);
    co_await io.close(fd);
#endif
    if (received!=content || low!=std::array<std::byte,2>{}) throw std::runtime_error("Truncated offset");
    co_return;
}

int main() {
    extent_list extents;
    extents.push_back({nullptr,extent::hole,position});
    extents.push_back({nullptr,position,8});
    auto part=extents.range(position+3,4);
    if (part.size()!=1 || part.front().offset!=position+3 || part.front().size!=4) return 1;
#ifdef _WIN32
    cardio::dispatcher_host_win32 dispatcher(cardio::dispatcher_thread_policy::current_thread);
#else
    cardio::dispatcher_host dispatcher;
#endif
    io_engine io(16);
    auto result=verify(io);
    dispatcher.park();
    if (!result.try_result()) return 1;
    std::cout<<sizeof(size_t)*8<<"-bit offsets OK\n";
}
