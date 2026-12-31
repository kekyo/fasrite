/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include "azure.h"
#include "startup.h"
#include "cli.h"
#include <array>
#include <iostream>
#include <filesystem>
#include <fstream>
#include <thread>
#ifdef _WIN32
#include <io.h>
#include <fcntl.h>
#else
#include <csignal>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <unistd.h>
#endif

using namespace fasrite;

static promise<void> echo(const http_request&, body_reader& in, response_writer& out) {
    string body;
    for (;;) {
        auto part = co_await in.next();
        if (part.empty()) break;
        if (body.size() + part.size() > 64 * 1024 * 1024) throw http_error{413, "RequestBodyTooLarge"};
        body.append(part);
    }
    co_await out.reply(200, body);
}

#ifdef _WIN32
// The console control callback runs on a system thread. Only signal the
// event there. Cancellation and socket ownership stay on the dispatcher.
static HANDLE stop_event;

static BOOL WINAPI interrupt(DWORD type) {
    if (type!=CTRL_C_EVENT && type!=CTRL_BREAK_EVENT) return FALSE;
    return SetEvent(stop_event);
}

struct console_stop {
    console_stop() {
        stop_event=CreateEventW(nullptr,TRUE,FALSE,nullptr);
        if (!stop_event || !SetConsoleCtrlHandler(interrupt,TRUE))
            throw std::system_error(GetLastError(),std::system_category(),"Console control handler");
    }
    ~console_stop() {
        SetConsoleCtrlHandler(interrupt,FALSE);
        CloseHandle(stop_event);
    }
};

static promise<void> stop_server(io_engine& io) {
    co_await cardio::from_win32_handle(stop_event);
    io.stopping.cancel();
    for (auto socket:io.sockets) ::shutdown(socket,SD_BOTH);
}
#else
// Block before libuv or digest workers start so the dispatcher receives the
// signal. A PID namespace init process also needs a non-default disposition.
static int stop_descriptor() {
    sigset_t mask;
    sigemptyset(&mask);
    sigaddset(&mask,SIGINT);
    sigaddset(&mask,SIGTERM);
    int rc=pthread_sigmask(SIG_BLOCK,&mask,nullptr);
    if (rc) throw std::system_error(rc,std::generic_category(),"pthread_sigmask");
    struct sigaction action{};
    action.sa_handler=[](int){};
    if (sigaction(SIGINT,&action,nullptr) || sigaction(SIGTERM,&action,nullptr))
        throw std::system_error(errno,std::generic_category(),"sigaction");
    int fd=signalfd(-1,&mask,SFD_NONBLOCK|SFD_CLOEXEC);
    if (fd<0) throw std::system_error(errno,std::generic_category(),"signalfd");
    return fd;
}

static promise<void> stop_server(io_engine& io,int fd) {
    co_await cardio::from_fd(fd,cardio::fd_event::read);
    io.stopping.cancel();
    // Wake outstanding accept/recv/send operations. Each coroutine retains
    // its descriptor and buffers until the actual completion arrives.
    for (int socket:io.sockets) ::shutdown(socket,SHUT_RDWR);
    co_return;
}
#endif

int main(int argc, char** argv) {
    try {
        command_line cli;
        if (!cli.parse(argc,argv)) return 0;
#ifdef _WIN32
        // The cross-platform service CLI uses LF-delimited progress records.
        if (cli.per_service && _setmode(_fileno(stdout),_O_BINARY)==-1)
            throw std::runtime_error("Cannot configure service output");
        WSADATA winsock{};
        if (WSAStartup(MAKEWORD(2,2),&winsock)) throw std::runtime_error("Winsock initialization failed");
        struct cleanup { ~cleanup(){WSACleanup();} } winsock_cleanup;
        console_stop signals;
        cardio::dispatcher_host_win32 dispatcher(cardio::dispatcher_thread_policy::current_thread);
#else
        struct stop_handle {
            int fd;
            ~stop_handle(){ if (fd>=0) ::close(fd); }
        };
#ifdef FASRITE_DIAGNOSTICS
        const bool stop_on_eof=std::getenv("FASRITE_STOP_ON_EOF")!=nullptr;
#else
        constexpr bool stop_on_eof=false;
#endif
        stop_handle signals{stop_on_eof?-1:stop_descriptor()};
        cardio::dispatcher_group group;
        cardio::dispatcher_host dispatcher(group);
        std::optional<cardio::dispatcher_host> worker_dispatcher;
        std::optional<digest_pool> digests;
        const auto hash_workers=!cli.benchmark && (cli.service=="all" || cli.service=="blob")?cli.hash_workers:0;
        if (hash_workers) digests.emplace(dispatcher,worker_dispatcher.emplace(group),2*hash_workers);
#endif
        io_engine io(1024);
        storage reader(io);
        auto settings=initialize(dispatcher,parse_accounts(reader,cli.config,cli.documents));
        for (const auto& item:settings.versions)
            if (!accounts().contains(item.first)) throw std::invalid_argument("Unknown storage account");
        const bool default_account_path=cli.account_path.empty() && !cli.location.empty();
        if (default_account_path) {
            cli.account_path=cli.location+"/__azurite_db_account_models__.json";
        }
        // Reject incompatible account data before creating any service files.
        if (!cli.location.empty()) {
            for (const auto* name:{"blob","queue","table"})
                if (std::filesystem::exists(cli.location+"/__azurite_db_"+name+"__.json"))
                    throw std::invalid_argument("Azurite workspace detected. Choose a separate --location.");
        }
        if (!cli.account_path.empty() && std::filesystem::exists(cli.account_path)) {
            account_store existing{cli.account_path,false,{},std::nullopt};
            initialize(dispatcher,existing.persisted(reader));
        }
        std::ofstream log;
        if (!cli.debug.empty()) {
            namespace fs=std::filesystem;
            const auto path=fs::weakly_canonical(fs::absolute(cli.debug));
            for (const auto& reserved:{cli.account_path,cli.options.cert,cli.options.key})
                if (!reserved.empty() && fs::weakly_canonical(fs::absolute(reserved))==path)
                    throw std::invalid_argument("--debug conflicts with a data or TLS file");
            if (!cli.location.empty()) {
                const auto relative=path.lexically_relative(fs::weakly_canonical(fs::absolute(cli.location)));
                if (!relative.empty() && (*relative.begin()=="blob" || *relative.begin()=="queue" ||
                    *relative.begin()=="table" || *relative.begin()=="accounts"))
                    throw std::invalid_argument("--debug must be outside service data directories");
            }
            fs::create_directories(path.parent_path());
            log.open(path,std::ios::app);
            log<<"Starting fasrite"<<std::endl;
#ifndef _WIN32
            log<<"I/O: "<<io.description<<std::endl;
#endif
            if (default_account_path) log<<"No account model store provided, using "<<cli.account_path<<std::endl;
            if (!log) throw std::runtime_error("Cannot write --debug file");
            cli.options.debug=&log;
        }
        auto remaining=cli.memory?std::make_shared<uint64_t>(cli.extent_limit):nullptr;
        const string names[]={"blob","queue","table"};
        std::vector<std::unique_ptr<storage>> stores;
        std::array<storage::registry,3> registries;
        std::vector<promise<void>> servers;
        for (unsigned i=0;i<3;++i) {
            const auto& name=names[i];
            if (cli.service!="all" && cli.service!=name) continue;
            for (const auto& [owner,keys]:accounts()) {
                auto& store=*stores.emplace_back(std::make_unique<storage>(io,cli.persistence,cli.buffers));
                store.owner=owner;
                if (i!=2) store.remaining_bytes=remaining;
                store.skip_api_version_check=cli.skip_check;
#ifndef _WIN32
                if (i==0 && digests) store.digests=&*digests;
#endif
                store.peers=&registries[i];
                registries[i][owner]=&store;
                string root=cli.location;
                if (!root.empty() && owner!=default_account) root+="/accounts/"+owner;
                auto recovery=store.restore(root,name);
                dispatcher.park();
                if (!recovery.try_result()) throw std::runtime_error("Incomplete recovery");
            }
        }
        if (stores.empty()) throw std::invalid_argument("Unknown service");
        std::optional<account_store> effective;
        if (!registries[0].empty()) {
            effective.emplace(cli.account_path,cli.account_path.empty(),std::move(settings.versions),std::nullopt);
            initialize(dispatcher,effective->open(reader));
        }
        for (unsigned i=0;i<3;++i) {
            if (cli.service!="all" && cli.service!=names[i]) continue;
            auto routes=std::make_shared<std::map<string,handler>>();
            for (const auto& [owner,store]:registries[i])
                routes->emplace(owner,cli.benchmark?handler(echo):i==0?blob_service(*store,cli.versioning || effective->versioning(owner).value_or(false),get(settings.files,owner)):
                    i==1?queue_service(*store):table_service(*store));
            handler handle=routes->begin()->second;
            if (routes->size()>1) handle=[routes](const http_request& req,body_reader& in,response_writer& out) {
                auto it=routes->find(request_account(req));
                // Unknown accounts receive the service's standard error response.
                return (it==routes->end()?routes->begin():it)->second(req,in,out);
            };
            auto selected=cli.port && (!cli.specified_port || cli.service=="all")?cli.port+i:cli.port;
            cli.options.host=cli.hosts[i];
            cli.options.keep_seconds=cli.timeouts[i];
            if (cli.per_service) {
                selected=cli.ports[i];
                cli.options.service=i==0?"Blob":i==1?"Queue":"Table";
            }
            servers.emplace_back(listen_http(io,selected,std::move(handle),cli.options));
            (void)servers.back().try_result();
        }
        for (auto& store:stores) servers.emplace_back(store->autosave());
#ifdef _WIN32
        cardio::fire_and_forget(stop_server(io));
#else
        if (!stop_on_eof) cardio::fire_and_forget(stop_server(io,signals.fd));
        // Recovery parks the primary dispatcher on its own. Start the workers
        // only once the listeners keep the shared dispatcher group alive.
        std::vector<std::jthread> threads;
        try {
            for (unsigned i=0;i<hash_workers;++i) threads.emplace_back([&] {
                cardio::set_current_dispatcher(&*worker_dispatcher);
                worker_dispatcher->park();
            });
        } catch (...) {
            group.shutdown();
            throw;
        }
#endif
        dispatcher.park();
        for (auto& server:servers) (void)server.try_result();
        // All connection, timer and worker continuations have drained. Finish
        // every store even if one account cannot publish its final generation.
        std::vector<promise<bool>> saves;
        for (auto& store:stores) saves.emplace_back(store->flush());
        dispatcher.park();
        bool complete=true;
        for (auto& save:saves) {
            const auto result=save.try_result();
            if (!result || !*result) complete=false;
        }
        if (!complete) throw std::runtime_error("Storage final save failed. Restart to recover the last complete generation.");
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
