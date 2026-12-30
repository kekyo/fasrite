#include "azure.h"
#include <iostream>
#include <nlohmann/json.hpp>

using namespace fasrite;

// The upstream fixture changes its account policy while two batches execute.
// Each request waits independently for the JS fixture. A delayed DELETE yields
// to the other account on the real dispatcher before native validation/commit.
static promise<bool> resolve_policy(storage& store,const context& ctx) {
    nlohmann::json call={{"id",ctx.id},{"account",ctx.account},{"path",ctx.path},{"method",ctx.req.method}};
    std::cout<<call.dump()<<std::endl;
    for (unsigned i=0;i<5000;++i) {
        auto reply=co_await store.read_config(ctx.id+".reply");
        if (!reply.empty()) co_return versioning_enabled(reply);
        co_await cardio::promises::delay(1);
    }
    throw std::runtime_error("Account policy callback timed out");
}

int main(int argc,char** argv) {
    try {
        cardio::dispatcher_host dispatcher;
        io_engine io(1024);
        storage::registry peers;
        std::map<string,std::unique_ptr<storage>> stores;
        std::map<string,handler> routes;
        for (const auto& [name,keys]:accounts()) {
            auto& store=*(stores[name]=std::make_unique<storage>(io));
            store.owner=name;
            store.peers=&peers;
            peers[name]=&store;
            auto recovery=store.restore(argc>1?string(argv[1])+"/"+name:string{},"blob");
            dispatcher.park();
            if (!recovery.try_result()) throw std::runtime_error("Incomplete recovery");
            routes[name]=blob_service(store,false,{},[&store](const context& ctx){return resolve_policy(store,ctx);});
        }
        auto server=listen_http(io,0,[&routes](const http_request& req,body_reader& in,response_writer& out) {
            return routes.at(request_account(req))(req,in,out);
        });
        (void)server.try_result();
        dispatcher.park();
        (void)server.try_result();
    } catch (const std::exception& error) {
        std::cerr<<error.what()<<std::endl;
        return 1;
    }
}
