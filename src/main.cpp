/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include "azure.h"
#include "startup.h"
#include "metrics.h"
#include <array>
#include <charconv>
#include <iostream>
#include <thread>
#ifdef _WIN32
#include <io.h>
#include <fcntl.h>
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

int main(int argc, char** argv) {
    try {
        uint16_t port = 10000;
        std::array<uint16_t,3> ports{10000,10001,10002};
        bool per_service=false;
        auto parse_port=[](string_view arg) {
            uint16_t value{};
            auto end=arg.data()+arg.size();
            auto parsed=std::from_chars(arg.data(),end,value);
            if (parsed.ec!=std::errc{} || parsed.ptr!=end) throw std::invalid_argument("Invalid port");
            return value;
        };
        bool benchmark = false;
        bool versioning = false;
        bool grouped=false;
        size_t buffers=2;
#ifndef _WIN32
        unsigned hash_workers=0;
#endif
        string location, service, config, documents, account_path;
        bool debug=false;
        bool skip_check=false;
        bool specified_port = false;
        listener_options options;
        for (int i = 1; i < argc; ++i) {
            const string_view option = argv[i];
            if (option=="--version" || option=="-v" || option=="version") {
                std::cout<<"fasrite (Azurite 3.38.0 compatibility target)"<<std::endl;
                return 0;
            }
            if (option=="--accessLog") options.access_log=true;
            else if ((option=="--blobPort" || option=="--queuePort" || option=="--tablePort") && i+1<argc) {
                per_service=true;
                ports[option=="--blobPort"?0:option=="--queuePort"?1:2]=parse_port(argv[++i]);
            }
            else if (option == "--echo") benchmark = true;
            else if (option == "--metrics") metrics::enabled=true;
#ifndef _WIN32
            else if (option=="--hash-workers" && i+1<argc) {
                const string_view count=argv[++i];
                if (count!="0" && count!="1" && count!="2" && count!="4" && count!="8")
                    throw std::invalid_argument("Invalid checksum worker count");
                hash_workers=count.front()-'0';
            }
#endif
            else if (option=="--buffers" && i+1<argc) {
                const string_view count=argv[++i];
                if (count!="1" && count!="2" && count!="4" && count!="8") throw std::invalid_argument("Invalid buffer count");
                buffers=count.front()-'0';
            }
            else if (option=="--durability" && i+1<argc) {
                const string_view policy=argv[++i];
                if (policy!="strict" && policy!="group") throw std::invalid_argument("Invalid durability");
                grouped=policy=="group";
            }
            else if (option == "--versioning") versioning = true;
            else if (option == "--accountConfigFilePath" && i+1<argc) config=argv[++i];
            else if (option == "--accountStorePath" && i+1<argc) account_path=argv[++i];
            else if (option == "--debug") debug=true;
            else if (option == "--accountConfigAsJson" && i+1<argc) documents=argv[++i];
            else if (option == "--skipApiVersionCheck") skip_check=true;
            else if (option == "--service" && i+1 < argc) service = argv[++i];
            else if (option == "--cert" && i+1 < argc) options.cert = argv[++i];
            else if (option == "--key" && i+1 < argc) options.key = argv[++i];
            else if (option=="--oauth") options.oauth=startup_oauth(i+1<argc?argv[++i]:"");
            else if (option == "--location" && i+1 < argc) location = argv[++i];
            else if (option == "--port" && i + 1 < argc) {
                specified_port=true;
                port=parse_port(argv[++i]);
            } else throw std::invalid_argument("Usage: fasrite [--echo] [--metrics] [--service all|blob|queue|table] [--port PORT | --blobPort N --queuePort N --tablePort N] [--accessLog] [--version] [--location DIR] [--durability strict|group] [--buffers 1|2|4|8]"
#ifndef _WIN32
                " [--hash-workers 0|1|2|4|8]"
#endif
                " [--versioning | --accountConfigFilePath [ACCOUNT:]FILE,... | --accountConfigAsJson [ACCOUNT:]JSON,...] [--skipApiVersionCheck] [--accountStorePath FILE] [--debug] [--cert PEM --key PEM [--oauth basic]]");
        }
        if (options.cert.empty()!=options.key.empty() || (options.oauth && options.cert.empty()))
            throw std::invalid_argument("TLS requires --cert and --key. Basic OAuth requires TLS.");
#ifdef _WIN32
        // The cross-platform service CLI uses LF-delimited progress records.
        if (per_service && _setmode(_fileno(stdout),_O_BINARY)==-1)
            throw std::runtime_error("Cannot configure service output");
        WSADATA winsock{};
        if (WSAStartup(MAKEWORD(2,2),&winsock)) throw std::runtime_error("Winsock initialization failed");
        struct cleanup { ~cleanup(){WSACleanup();} } winsock_cleanup;
        cardio::dispatcher_host_win32 dispatcher(cardio::dispatcher_thread_policy::current_thread);
#else
        cardio::dispatcher_group group;
        cardio::dispatcher_host dispatcher(group);
        std::optional<cardio::dispatcher_host> worker_dispatcher;
        std::optional<digest_pool> digests;
        if (hash_workers) digests.emplace(dispatcher,worker_dispatcher.emplace(group),2*hash_workers);
#endif
        io_engine io(1024);
        if (per_service && specified_port) throw std::invalid_argument("Conflicting port options");
        if (service.empty()) service=specified_port || benchmark?"blob":"all";
        if (service=="all" && port>65533) throw std::invalid_argument("Insufficient port range");
        if (benchmark && service!="blob") throw std::invalid_argument("Echo requires a single listener");
        if (versioning && (!config.empty() || !documents.empty()))
            throw std::invalid_argument("Conflicting Blob versioning settings");
        const auto* env=std::getenv("AZURITE_SKIP_API_VERSION_CHECK");
        skip_check=skip_version_check(skip_check,env?env:"");
        storage reader(io);
        auto settings=initialize(dispatcher,parse_accounts(reader,config,documents));
        for (const auto& item:settings.versions)
            if (!accounts().contains(item.first)) throw std::invalid_argument("Unknown storage account");
        const string names[]={"blob","queue","table"};
        std::vector<std::unique_ptr<storage>> stores;
        std::array<storage::registry,3> registries;
        std::vector<promise<void>> servers;
        for (unsigned i=0;i<3;++i) {
            const auto& name=names[i];
            if (service!="all" && service!=name) continue;
            for (const auto& [owner,keys]:accounts()) {
                auto& store=*stores.emplace_back(std::make_unique<storage>(io,grouped,buffers));
                store.owner=owner;
                store.skip_api_version_check=skip_check;
#ifndef _WIN32
                if (i==0 && digests) store.digests=&*digests;
#endif
                store.peers=&registries[i];
                registries[i][owner]=&store;
                string root=location;
                if (!root.empty() && owner!=default_account) root+="/accounts/"+owner;
                auto recovery=store.restore(root,name);
                dispatcher.park();
                if (!recovery.try_result()) throw std::runtime_error("Incomplete recovery");
            }
        }
        if (stores.empty()) throw std::invalid_argument("Unknown service");
        std::optional<account_store> effective;
        if (!registries[0].empty()) {
            if (account_path.empty() && !location.empty()) {
                account_path=location+"/__azurite_db_account_models__.json";
                if (debug) std::clog<<"No account model store provided, using "<<account_path<<std::endl;
            }
            effective.emplace(account_path,account_path.empty(),std::move(settings.versions),std::nullopt);
            initialize(dispatcher,effective->open(reader));
        }
        for (unsigned i=0;i<3;++i) {
            if (service!="all" && service!=names[i]) continue;
            auto routes=std::make_shared<std::map<string,handler>>();
            for (const auto& [owner,store]:registries[i])
                routes->emplace(owner,benchmark?handler(echo):i==0?blob_service(*store,versioning || effective->versioning(owner).value_or(false),get(settings.files,owner)):
                    i==1?queue_service(*store):table_service(*store));
            handler handle=routes->begin()->second;
            if (routes->size()>1) handle=[routes](const http_request& req,body_reader& in,response_writer& out) {
                auto it=routes->find(request_account(req));
                // Unknown accounts receive the service's standard error response.
                return (it==routes->end()?routes->begin():it)->second(req,in,out);
            };
            auto selected=port && (!specified_port || service=="all")?port+i:port;
            if (per_service) {
                selected=ports[i];
                options.service=i==0?"Blob":i==1?"Queue":"Table";
            }
            servers.emplace_back(listen_http(io,selected,std::move(handle),options));
            (void)servers.back().try_result();
        }
#ifndef _WIN32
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
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
