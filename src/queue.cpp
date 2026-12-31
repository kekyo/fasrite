/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include "azure.h"
#include <algorithm>
#include <charconv>
#include <libxml/parser.h>
#include <unordered_map>

namespace fasrite {
using milliseconds = int64_t;
using position = std::pair<milliseconds,uint64_t>;
static constexpr milliseconds never = 253402300799999;

static milliseconds clock_ms() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
}

static int64_t parameter(const context& ctx,string_view name,int64_t fallback,int64_t min,int64_t max) {
    auto it=ctx.query.find(name);
    if (it==ctx.query.end()) return fallback;
    auto& raw=it->second;
    int64_t value{};
    auto end=raw.data()+raw.size();
    auto parsed=std::from_chars(raw.data(),end,value);
    if (parsed.ec!=std::errc{} || parsed.ptr!=end) throw http_error{400,"InvalidQueryParameterValue"};
    if (value<min || value>max) throw http_error{400,"OutOfRangeQueryParameterValue"};
    return value;
}

static string parse_message(const string& body) {
    if (body.find("<!DOCTYPE")!=string::npos) throw http_error{400,"InvalidXmlDocument"};
    std::unique_ptr<xmlDoc,decltype(&xmlFreeDoc)> doc(
        xmlReadMemory(body.data(),body.size(),nullptr,"UTF-8",XML_PARSE_NONET|XML_PARSE_NOERROR|XML_PARSE_NOWARNING),xmlFreeDoc);
    auto root=doc?xmlDocGetRootElement(doc.get()):nullptr;
    if (!root || doc->intSubset || doc->extSubset ||
        !xmlStrEqual(root->name,BAD_CAST "QueueMessage"))
        throw http_error{400,"InvalidXmlDocument"};
    for (auto node=root->children;node;node=node->next) {
        if (node->type!=XML_ELEMENT_NODE) continue;
        if (xmlStrEqual(node->name,BAD_CAST "MessageText")) {
            std::unique_ptr<xmlChar,xmlFreeFunc> value(xmlNodeGetContent(node),xmlFree);
            if (!value) throw http_error{400,"InvalidXmlDocument"};
            string message(reinterpret_cast<char*>(value.get()));
            if (message.size()>65536) throw http_error{413,"RequestBodyTooLarge"};
            return message;
        }
    }
    throw http_error{400,"InvalidXmlDocument"};
}

struct queue_index {
    std::map<position,string> visible,expires;
    std::unordered_map<string,std::pair<position,position>> by_id;
    uint64_t serial=0;

    void remove(const string& key) {
        auto entry=by_id.find(key);
        if (entry==by_id.end()) return;
        visible.erase(entry->second.first);
        expires.erase(entry->second.second);
        by_id.erase(entry);
    }
    void add(const string& key,const record& row) {
        auto& f=row.fields;
        uint64_t seq=std::stoull(f.at("seq"));
        serial=std::max(serial,seq);
        position when{std::stoll(f.at("when")),seq},until{std::stoll(f.at("expiry")),seq};
        by_id[key]={when,until};
        visible[when]=key;
        if (until.first!=never) expires[until]=key;
    }
    // Only transaction callbacks may observe this index. A failed disk
    // commit closes the writer until recovery rebuilds all three indexes.
    void stage(const changes& batch) {
        for (auto& [key,row]:batch) if (key.starts_with("m/")) {
            remove(key);
            if (row) add(key,*row);
        }
    }
    void expire(changes& batch,milliseconds now) {
        while (!expires.empty() && expires.begin()->first.first<=now) {
            auto key=expires.begin()->second;
            batch[key]=std::nullopt;
            remove(key);
        }
    }
};
using queue_indexes=std::map<string,queue_index>;

static promise<void> collect(storage& store,std::weak_ptr<queue_indexes> weak) {
    for (;;) {
        try { co_await cardio::promises::delay(1000,store.stopping()); }
        catch (const cardio::canceled_exception&) { co_return; }
        auto all=weak.lock();
        if (!all) co_return;
        try {
            co_await store.transact([&](changes& batch) {
                auto now=clock_ms();
                for (auto& [name,idx]:*all) idx.expire(batch,now);
            });
        } catch (const http_error& error) {
            // Expiration is a write. Retry on the next tick after a failed
            // periodic save has been recovered.
            if (error.status!=503) throw;
        } catch (const std::exception&) {
            // The next startup will rebuild the indexes after an I/O failure.
            co_return;
        }
    }
}

static string list_queues(const storage& store,const context& ctx) {
    auto prefix=get(ctx.query,"prefix"),marker=get(ctx.query,"marker");
    auto count=parameter(ctx,"maxresults",5000,1,5000);
    string endpoint=(ctx.req.encrypted?"https://":"http://")+string(ctx.req.get("host"))+"/"+ctx.account;
    string body="<EnumerationResults ServiceEndpoint=\""+xml(endpoint)+"\"><Prefix>"+xml(prefix)+
        "</Prefix><Marker>"+xml(marker)+"</Marker><MaxResults>"+std::to_string(count)+"</MaxResults><Queues>";
    string last,next;
    auto start="q/"+prefix;
    for (auto it=store.rows.lower_bound(start);it!=store.rows.end() && it->first.starts_with(start);++it) {
        auto name=it->first.substr(2);
        if (name<=marker) continue;
        if (!count--) {next=last;break;}
        last=name;
        body+="<Queue><Name>"+xml(name)+"</Name>";
        if (get(ctx.query,"include")=="metadata") body+=metadata_xml(it->second);
        body+="</Queue>";
    }
    return body+"</Queues><NextMarker>"+xml(next)+"</NextMarker></EnumerationResults>";
}

static string date_field(const record& row,const char* field) {
    return http_date(std::stoll(row.fields.at(field))/1000);
}

static promise<string> message_xml(storage& store,const record& row,bool peek,bool enqueue) {
    const auto& f=row.fields;
    string text="<QueueMessage><MessageId>"+f.at("id")+"</MessageId><InsertionTime>"+date_field(row,"created")+
        "</InsertionTime><ExpirationTime>"+date_field(row,"expiry")+"</ExpirationTime>";
    if (!peek) text+="<PopReceipt>"+f.at("receipt")+"</PopReceipt><TimeNextVisible>"+date_field(row,"when")+"</TimeNextVisible>";
    if (!enqueue) {
        string body;
        response_writer capture{{},[&](string_view part)->promise<void>{body+=part;co_return;}};
        co_await store.send(row,capture);
        text+="<DequeueCount>"+f.at("count")+"</DequeueCount><MessageText>"+xml(body)+"</MessageText>";
    }
    co_return text+"</QueueMessage>";
}

static promise<void> serve_queue(storage& store,queue_indexes& queues,const context& ctx,body_reader& in,response_writer& out) {
    const auto& req=ctx.req;
    auto& verb=req.method;
    auto comp=get(ctx.query,"comp");
    auto slash=ctx.path.find('/');
    auto name=ctx.path.substr(0,slash);
    auto path=slash==string::npos?string{}:ctx.path.substr(slash+1);
    auto body=co_await read_text(in,512*1024);
    auto headers=ctx.common;
    if (ctx.path.empty() && comp=="list" && verb=="GET") {
        co_await out.reply(200,list_queues(store,ctx),headers+"Content-Type: application/xml\r\n");
        co_return;
    }
    if (name.size()<3 || name.size()>63) throw http_error{400,"OutOfRangeInput"};
    if (name.starts_with('-') || name.ends_with('-') || name.find("--")!=string::npos ||
        name.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789-")!=string::npos)
        throw http_error{400,"InvalidResourceName"};
    const string key="q/"+name,root="m/"+name+"/";
    bool enqueue=path=="messages" && verb=="POST";
    bool update=path.starts_with("messages/") && verb=="PUT";
    bool peek=get(ctx.query,"peekonly")=="true";
    record payload;
    if (enqueue || (update && !body.empty())) {
        auto text=parse_message(body);
        if (!store.embed(payload,text)) co_await store.append(payload,text);
    }
    int status=200;
    string response;
    std::vector<record> messages;
    // Expiration is independent of a subsequent request failing validation.
    if (auto it=queues.find(name);it!=queues.end() && !it->second.expires.empty() &&
        it->second.expires.begin()->first.first<=clock_ms()) {
        co_await store.transact([&](changes& batch) {
            if (auto target=queues.find(name);target!=queues.end()) target->second.expire(batch,clock_ms());
        });
    }
    co_await store.transact([&](changes& batch) {
        auto now=clock_ms();
        auto found=store.rows.find(key);
        bool create=path.empty() && verb=="PUT" && comp.empty();
        if (found==store.rows.end() && !create) throw http_error{404,"QueueNotFound"};
        auto& index=queues[name];
        if (path.empty()) {
            record row;
            if (found!=store.rows.end()) row=found->second;
            if (create) {
                record candidate;
                set_properties(req,candidate);
                if (found==store.rows.end()) {
                    batch[key]=std::move(candidate);
                    status=201;
                } else {
                    auto existing=row.fields;
                    std::erase_if(existing,[](auto& f){return f.first.starts_with("@acl");});
                    if (existing!=candidate.fields) throw http_error{409,"QueueAlreadyExists"};
                    status=204;
                }
            } else if (verb=="DELETE") {
                for (const auto& [id,times]:index.by_id) batch[id]=std::nullopt;
                batch[key]=std::nullopt;
                status=204;
            } else if (comp=="acl" && verb=="GET") {
                response=row.fields.contains("@acl")?row.fields.at("@acl"):"<SignedIdentifiers/>";
            } else if (comp=="acl" && verb=="PUT") {
                set_acl(row,body,"raup");
                batch[key]=std::move(row);
                status=204;
            } else if (comp=="metadata" && verb=="PUT") {
                set_metadata(req,row);
                batch[key]=std::move(row);
                status=204;
            } else if (verb=="GET" || verb=="HEAD") {
                headers+=fields(row)+"x-ms-approximate-messages-count: "+std::to_string(index.by_id.size())+"\r\n";
            } else throw http_error{400,"InvalidOperation"};
        } else if (enqueue) {
            auto timeout=parameter(ctx,"visibilitytimeout",0,0,604800);
            auto ttl=parameter(ctx,"messagettl",604800,-1,INT64_MAX);
            if (ttl!=-1 && (ttl==0 || (ctx.query.contains("messagettl") && ttl<=timeout))) throw http_error{400,"InvalidQueryParameterValue"};
            auto expiry=ttl<0 || ttl>(never-now)/1000?never:now+ttl*1000;
            string id=identifier();
            payload.fields={{"id",id},{"seq",std::to_string(++index.serial)},{"created",std::to_string(now)},
                {"count","0"},{"receipt",identifier()},{"when",std::to_string(now+timeout*1000)},{"expiry",std::to_string(expiry)}};
            messages.push_back(payload);
            batch[root+id]=std::move(payload);
            status=201;
        } else if (path=="messages" && verb=="GET") {
            auto count=parameter(ctx,"numofmessages",1,1,32);
            auto timeout=parameter(ctx,"visibilitytimeout",30,1,604800);
            for (const auto& [when,id]:index.visible) {
                if (when.first>now || !count--) break;
                auto row=store.rows.at(id);
                if (!peek) {
                    row.fields["when"]=std::to_string(now+timeout*1000);
                    row.fields["receipt"]=identifier();
                    row.fields["count"]=std::to_string(std::stoull(row.fields.at("count"))+1);
                    batch[id]=row;
                }
                messages.push_back(std::move(row));
            }
        } else if (path=="messages" && verb=="DELETE") {
            for (const auto& [id,times]:index.by_id) batch[id]=std::nullopt;
            status=204;
        } else if (path.starts_with("messages/") && (verb=="DELETE" || update)) {
            auto id=root+path.substr(9);
            if (!index.by_id.contains(id)) throw http_error{404,"MessageNotFound"};
            auto row=store.rows.at(id);
            if (get(ctx.query,"popreceipt")!=row.fields.at("receipt")) throw http_error{400,"PopReceiptMismatch"};
            if (update) {
                auto delay=parameter(ctx,"visibilitytimeout",0,0,604800);
                if (!body.empty()) {row.size=payload.size;row.chunks=std::move(payload.chunks);}
                row.fields["receipt"]=identifier();
                row.fields["when"]=std::to_string(now+delay*1000);
                headers+="x-ms-popreceipt: "+row.fields.at("receipt")+"\r\nx-ms-time-next-visible: "+date_field(row,"when")+"\r\n";
                batch[id]=std::move(row);
            } else batch[id]=std::nullopt;
            status=204;
        } else throw http_error{400,"InvalidOperation"};
        index.stage(batch);
        if (path.empty() && verb=="DELETE") queues.erase(name);
    });
    if (enqueue || (path=="messages" && verb=="GET")) {
        response="<QueueMessagesList>";
        for (auto& row:messages) response+=co_await message_xml(store,row,peek,enqueue);
        response+="</QueueMessagesList>";
    }
    if (!response.empty()) headers+="Content-Type: application/xml\r\n";
    co_await out.reply(status,response,headers);
}

handler queue_service(storage& store) {
    auto queues=std::make_shared<queue_indexes>();
    for (auto& [key,row]:store.rows) {
        if (!key.starts_with("m/")) continue;
        (*queues)[key.substr(2,key.find('/',2)-2)].add(key,row);
    }
    cardio::fire_and_forget(collect(store,queues));
    return azure_service(store,[&store,queues](const context& ctx,body_reader& in,response_writer& out) {
        return serve_queue(store,*queues,ctx,in,out);
    },"queue");
}
} // namespace fasrite
