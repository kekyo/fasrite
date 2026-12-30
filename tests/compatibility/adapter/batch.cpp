/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include "azure.h"
#include <array>
#include <iostream>
#include <nlohmann/json.hpp>
#include <span>

using namespace fasrite;

// The upstream fixture changes its account policy while two batches execute.
// Each request waits independently for the JS fixture. A delayed DELETE yields
// to the other account on the real dispatcher before native validation/commit.
using callbacks=std::map<string,cardio::promise_source<bool>>;

static promise<bool> resolve_policy(io_engine& io,callbacks& pending,const context& ctx) {
    nlohmann::json call={{"id",ctx.id},{"account",ctx.account},{"path",ctx.path},{"method",ctx.req.method}};
    auto reply=pending[ctx.id].get_promise();
    const auto message=call.dump()+"\n";
    if (co_await cardio::io_urings::write(io,STDOUT_FILENO,std::as_bytes(std::span(message)))!=message.size())
        throw std::runtime_error("Incomplete callback request");
    co_return co_await reply;
}

// Replies may arrive in a different order from the requests. Each line
// contains the original request UUID and the policy result.
static promise<void> receive_replies(io_engine& io,callbacks& pending) {
    std::array<char,4096> buffer;
    string line;
    for (;;) {
        auto n=co_await cardio::io_urings::read(io,STDIN_FILENO,std::as_writable_bytes(std::span(buffer)));
        if (!n) break;
        for (char c:string_view(buffer.data(),n)) {
            if (c!='\n') {
                if (line.size()>=4096) throw std::runtime_error("Oversized policy response");
                line+=c;
                continue;
            }
            auto reply=nlohmann::json::parse(line);
            auto node=pending.extract(reply.at("id").get<string>());
            if (!node) throw std::runtime_error("Invalid policy response");
            node.mapped().resolve(reply.at("result").get<bool>());
            line.clear();
        }
    }
    for (auto& [id,source]:pending) source.reject(std::runtime_error("Driver pipe closed"));
    pending.clear();
}

int main(int argc,char** argv) {
    try {
        cardio::dispatcher_host dispatcher;
        io_engine io(1024);
        storage::registry peers;
        callbacks pending;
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
            routes[name]=blob_service(store,false,{},[&](const context& ctx){return resolve_policy(io,pending,ctx);});
        }
        auto replies=receive_replies(io,pending);
        auto server=listen_http(io,0,[&routes](const http_request& req,body_reader& in,response_writer& out) {
            return routes.at(request_account(req))(req,in,out);
        });
        (void)server.try_result();
        dispatcher.park();
        (void)server.try_result();
        (void)replies.try_result();
    } catch (const std::exception& error) {
        std::cerr<<error.what()<<std::endl;
        return 1;
    }
}
