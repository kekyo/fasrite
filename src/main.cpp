#include "azure.h"
#include "metrics.h"
#include <array>
#include <charconv>
#include <iostream>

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
        bool benchmark = false;
        bool versioning = false;
        bool grouped=false;
        size_t buffers=2;
        string location, service, config;
        bool specified_port = false;
        security options;
        for (int i = 1; i < argc; ++i) {
            const string_view option = argv[i];
            if (option == "--echo") benchmark = true;
            else if (option == "--metrics") metrics::enabled=true;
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
            else if (option == "--service" && i+1 < argc) service = argv[++i];
            else if (option == "--cert" && i+1 < argc) options.cert = argv[++i];
            else if (option == "--key" && i+1 < argc) options.key = argv[++i];
            else if (option == "--oauth" && i+1 < argc && string_view(argv[++i])=="basic") options.oauth = true;
            else if (option == "--location" && i+1 < argc) location = argv[++i];
            else if (option == "--port" && i + 1 < argc) {
                specified_port=true;
                const string_view arg = argv[++i];
                auto end = arg.data() + arg.size();
                auto result = std::from_chars(arg.data(), end, port);
                if (result.ec != std::errc{} || result.ptr != end) throw std::invalid_argument("Invalid port");
            } else throw std::invalid_argument("Usage: fasrite [--echo] [--metrics] [--service all|blob|queue|table] [--port PORT] [--location DIR] [--durability strict|group] [--buffers 1|2|4|8] [--versioning | --accountConfigFilePath [ACCOUNT:]FILE,...] [--cert PEM --key PEM [--oauth basic]]");
        }
        if (options.cert.empty()!=options.key.empty() || (options.oauth && options.cert.empty()))
            throw std::invalid_argument("TLS requires --cert and --key. Basic OAuth requires TLS.");
#ifdef _WIN32
        WSADATA winsock{};
        if (WSAStartup(MAKEWORD(2,2),&winsock)) throw std::runtime_error("Winsock initialization failed");
        struct cleanup { ~cleanup(){WSACleanup();} } winsock_cleanup;
        cardio::dispatcher_host_win32 dispatcher(cardio::dispatcher_thread_policy::current_thread);
#else
        cardio::dispatcher_host dispatcher;
#endif
        io_engine io(1024);
        if (service.empty()) service=specified_port || benchmark?"blob":"all";
        if (service=="all" && port>65533) throw std::invalid_argument("Insufficient port range");
        if (benchmark && service!="blob") throw std::invalid_argument("Echo requires a single listener");
        if (versioning && !config.empty()) throw std::invalid_argument("Conflicting Blob versioning settings");
        properties files;
        for (string_view remaining(config);!remaining.empty();) {
            auto end=remaining.find(',');
            auto item=remaining.substr(0,end);
            remaining.remove_prefix(end==string_view::npos?remaining.size():end+1);
            const auto colon=item.find(':');
            string owner(default_account);
            if (colon!=string_view::npos && colon>1) {
                owner=item.substr(0,colon);
                item.remove_prefix(colon+1);
            }
            if (item.empty() || !accounts().contains(owner) || files.contains(owner))
                throw std::invalid_argument("Invalid account configuration path");
            files[owner]=item;
        }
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
                store.peers=&registries[i];
                registries[i][owner]=&store;
                string root=location;
                if (!root.empty() && owner!=default_account) root+="/accounts/"+owner;
                auto recovery=store.restore(root,name);
                dispatcher.park();
                if (!recovery.try_result()) throw std::runtime_error("Incomplete recovery");
                if (i==0 && files.contains(owner)) {
                    auto content=store.read_config(files.at(owner));
                    dispatcher.park();
                    auto result=content.try_result();
                    if (!result) throw std::runtime_error("Incomplete account configuration");
                    versioning_enabled(*result);
                }
            }
        }
        if (stores.empty()) throw std::invalid_argument("Unknown service");
        for (unsigned i=0;i<3;++i) {
            if (service!="all" && service!=names[i]) continue;
            auto routes=std::make_shared<std::map<string,handler>>();
            for (const auto& [owner,store]:registries[i])
                routes->emplace(owner,benchmark?handler(echo):i==0?blob_service(*store,versioning,get(files,owner)):
                    i==1?queue_service(*store):table_service(*store));
            handler handle=routes->begin()->second;
            if (routes->size()>1) handle=[routes](const http_request& req,body_reader& in,response_writer& out) {
                auto it=routes->find(request_account(req));
                // Unknown accounts receive the service's standard error response.
                return (it==routes->end()?routes->begin():it)->second(req,in,out);
            };
            auto selected=port && (!specified_port || service=="all")?port+i:port;
            servers.emplace_back(listen_http(io,selected,std::move(handle),options));
            (void)servers.back().try_result();
        }
        dispatcher.park();
        for (auto& server:servers) (void)server.try_result();
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
