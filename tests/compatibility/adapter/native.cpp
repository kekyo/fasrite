/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include "conditions.h"
#include "startup.h"
#include "blob.h"
#include "multipart.h"
#include "query.h"
#include "tags.h"
#include "table.h"
#include <iostream>
#include <nlohmann/json.hpp>

using namespace fasrite;
using json=nlohmann::json;

static std::optional<int64_t> seconds(const json& input,const char* name) {
    if (!input.contains(name)) return {};
    const auto ms=input.at(name).get<int64_t>();
    return ms/1000-(ms%1000<0);
}

static string_view table_path(string_view uri) {
    auto target=batch_target(uri);
    return target.substr(0,target.find_first_of("(?"));
}

static json table_request(const string& op,const json& args) {
    if (op=="path") return table_path(args.at("uri").get_ref<const string&>());
    if (op=="header") {
        string block;
        for (const auto& line:args.at("lines")) {
            auto raw=line.get<string>();
            if (raw.starts_with("HTTP/")) continue;
            if (raw.ends_with('\r')) raw.pop_back();
            block+=raw+"\r\n";
        }
        string_view body=block;
        http_request req;
        req.fields=batch_headers(body);
        return req.get(args.at("key").get<string>());
    }
    if (op=="int64") {
        int64_t value{};
        auto error=parse_int64(args.at("value").get<string>(),value);
        if (error!=std::errc{}) return json{{"error",error==std::errc::result_out_of_range?"range":"syntax"}};
        return args;
    }
    if (op=="present") {
        const auto& e=args.at("entity");
        auto row=e.at("properties");
        row["PartitionKey"]=e.at("PartitionKey");
        row["RowKey"]=e.at("RowKey");
        row["Timestamp"]=e.at("lastModifiedTime");
        http_request req;
        req.target="/devstoreaccount1/";
        req.fields.emplace_back("accept",args.at("accept").get<string>());
        return present(context(req,"table"),"",row,e.at("eTag"),false).dump();
    }
    if (op=="encode") {
        auto method=args.at("method").get<string>();
        string fields;
        if (args.contains("etag")) fields+="ETag: "+args.at("etag").get<string>()+"\r\n";
        if (method=="POST") {
            auto uri=args.at("uri").get<string>();
            auto prefix=uri.find_last_of('/')+1;
            auto row=json::parse(args.at("entity").get<string>());
            fields+="Location: "+uri.substr(0,prefix)+path_of(uri.substr(prefix),row)+"\r\n";
        }
        return table_part("","",method,args.at("status"),fields,args.at("body").get_ref<const string&>());
    }
    const auto& text=args.at("text").get_ref<const string&>();
    auto ending=batch_newline(text);
    auto boundary=text.substr(0,text.find(ending));
    http_request outer;
    outer.fields.emplace_back("Content-Type","multipart/mixed;boundary="+boundary.substr(2));
    if (op=="boundary") {
        string changeset=boundary;
        auto line=text.substr(boundary.size()+ending.size());
        auto block=line.substr(0,line.find(ending));
        auto type=block.substr(block.find(':')+1);
        if (lower(type).find("multipart/mixed")!=string::npos) changeset=batch_boundary(type).substr(2);
        return json{{"lineEnding",ending},{"batchBoundary",batch_boundary(outer.get("content-type"))},{"changesetBoundary",changeset}};
    }
    auto result=json::array();
    for (auto& item:parse_batch(outer,text)) {
        auto path=table_path(item.uri);
        auto raw=json::array({"HTTP/1.1"});
        for (auto& [name,value]:item.request.fields) raw.push_back(name+": "+value);
        result.push_back({{"httpMethod",item.request.method},{"uri",item.uri},
            {"path",path.substr(path.find_last_of('/')+1)},{"jsonRequestBody",item.body},{"rawHeaders",raw}});
    }
    return result;
}

static promise<json> extent_operation(storage& store,const string& op,const json& args) {
    if (op=="init") co_return store.total_size();
    if (op=="chunks") {
        store.set_limit(args.at("limit"));
        json result;
        for (auto& step:args.at("history")) {
            const auto action=step.at("action").get<string>();
            const auto prefix=step.value("category","")+"/";
            const auto key=prefix+step.value("id","");
            if (action=="sizeLimit") result=store.size_limit();
            else if (action=="totalSize") result=store.total_size();
            else if (action=="setSizeLimit") result=store.set_limit(step.at("value"));
            else if (action=="get") {
                result=nullptr;
                if (auto it=store.rows.find(key);it!=store.rows.end()) {
                    auto data=json::array();
                    for (size_t n=0;n<it->second.chunks.size();++n) {
                        const auto& part=it->second.chunks[n];
                        data.push_back(base64(string_view(*part.memory).substr(part.offset,part.size)));
                    }
                    result={{"id",step.at("id")},{"count",it->second.size},{"chunks",data}};
                }
            } else {
                record row;
                if (action=="set") {
                    for (auto& chunk:step.at("chunks")) {
                        auto bytes=unbase64(chunk.get<string>());
                        co_await store.append(row,bytes);
                    }
                    // The supplied count is the logical length; the final
                    // backing buffer may contain unused capacity.
                    row.size=step.at("count");
                }
                try {
                    co_await store.transact([&](changes& batch) {
                        if (action=="set") batch[key]=std::move(row);
                        else if (action=="delete") batch[key]=std::nullopt;
                        else if (action=="clear") {
                            for (auto& [name,item]:store.rows)
                                if (name.starts_with(prefix)) batch[name]=std::nullopt;
                        } else throw std::runtime_error("Invalid memory operation");
                    });
                    result=true;
                } catch (const http_error& e) {
                    if (e.code!="MemoryLimitExceeded") throw;
                    result=false;
                }
            }
        }
        co_return result;
    }
    if (op=="append" || op=="abort") {
        record row;
        size_t index=0;
        string bytes;
        auto& chunks=args.at("chunks");
        body_reader in{[&]()->promise<string_view>{
            if (index<chunks.size()) {
                bytes=unbase64(chunks.at(index++).get<string>());
                co_return bytes;
            }
            if (op=="abort") throw http_error{400,"InputInterrupted"};
            co_return string_view{};
        }};
        try {
            co_await store.upload(row,in,false,[](string_view){return std::nullopt;});
        } catch (const http_error& e) {
            if (e.code!="InputInterrupted") throw;
            co_return json{{"interrupted",e.code}};
        }
        const auto id=identifier();
        const auto offset=row.chunks.empty()?0:row.chunks.front().offset;
        json result={{"id",id},{"count",row.size},{"offset",offset}};
        co_await store.transact([&](changes& batch){batch[id]=std::move(row);});
        co_return result;
    }
    if (op=="range") {
        record combined;
        for (auto& id:args.at("ids")) {
            auto& row=store.rows.at(id.get<string>());
            combined.chunks.append(row.chunks);
        }
        combined.chunks=slice(combined,args.at("start"),args.at("count"));
        string content;
        response_writer output{{},[&](string_view bytes)->promise<void>{content+=bytes;co_return;}};
        co_await store.send(combined,output);
        co_return base64(content);
    }
    throw std::runtime_error("Unknown extent operation");
}

static json invoke(const string& op,const json& args) {
    if (op=="readText") {
        std::vector<string> chunks;
        for (const auto& part:args.at("chunks"))
            chunks.push_back(unbase64(part.get<string>()));
        size_t index=0;
        body_reader in{[&]() -> promise<string_view> {
            if (index==chunks.size()) co_return string_view{};
            co_return string_view(chunks[index++]);
        }};
        cardio::dispatcher_host dispatcher;
        auto body=initialize(dispatcher,read_text(in));
        return json{{"body",body},{"value",json::parse(body).get<string>()}};
    }
    if (op=="accountStore") {
        const auto action=args.at("action").get<string>();
        account_store models{args.at("path").get<string>(),args.value("memory",false),
            args.at("supplied").get<account_flags>(),std::nullopt};
        if (args.contains("active")) models.active=args.at("active").get<account_flags>();
        if (action=="init" || action=="persisted") {
            cardio::dispatcher_host dispatcher;
            io_engine io(16);
            storage reader(io);
            if (action=="init") {
                initialize(dispatcher,models.open(reader));
                return *models.active;
            }
            auto flags=initialize(dispatcher,models.persisted(reader));
            json result=json::array();
            for (const auto& [key,enabled]:flags) if (enabled) result.push_back(key);
            return result;
        }
        if (action=="get") {
            const auto key=lower(args.at("key").get<string>());
            auto enabled=models.versioning(key);
            if (!enabled) return nullptr;
            return json{{"key",key},{"isBlobVersioningEnabled",*enabled}};
        }
        if (action=="has" || action=="configured") return models.any_enabled(action=="configured");
        if (action=="clean") { models.clean(); return nullptr; }
        if (action=="open") return models.initialized();
        if (action=="close") { models.close(); return models.initialized(); }
        if (action=="path") return models.path;
        throw std::runtime_error("Unknown account operation");
    }
    if (op=="parseAccounts") {
        cardio::dispatcher_host dispatcher;
        io_engine io(16);
        storage reader(io);
        auto settings=initialize(dispatcher,parse_accounts(reader,args.value("accountConfigFilePath",""),args.value("accountConfigAsJson","")));
        if (settings.versions.empty()) return nullptr;
        json entries=json::array();
        for (const auto& [key,enabled]:settings.versions)
            entries.push_back({key,{{"key",key},{"isBlobVersioningEnabled",enabled}}});
        return entries;
    }
    if (op=="environment") {
        const auto value=args.value("value","");
        if (args.value("oauth",false))
            return value.empty() && !args.value("explicit",false) ? json(nullptr) :
                json(startup_oauth(value)?"basic":"");
        return skip_version_check(args.value("skipApiVersionCheck",false),value);
    }
    if (op=="createAppend" || op=="appendBlock") {
        validate_append_length(args.at("length"),op=="createAppend",args.value("loose",false));
        if (op=="appendBlock") {
            http_request req;
            if (args.contains("md5")) req.fields.emplace_back("content-md5",args.at("md5"));
            std::vector<string> chunks;
            for (auto& chunk:args.at("chunks")) chunks.push_back(unbase64(chunk.get<string>()));
            blob_checksums(req,chunks);
        }
        return nullptr;
    }
    if (op=="pageRanges") {
        properties ranges;
        for (auto& r:args.at("ranges"))
            ranges.emplace(page_key(r.at("start").get<uint64_t>()),std::to_string(r.at("end").get<uint64_t>()+1));
        auto [first,end]=affected_pages(ranges,args.at("start"),args.at("end").get<uint64_t>()+1);
        return json::array({first==ranges.cend()?json(nullptr):json(std::distance(ranges.cbegin(),first)),
            std::distance(ranges.cbegin(),end)-1});
    }
    if (op=="oauthLevel") {
        try {return json{{"basic",basic_oauth(args.at("level").get<string>())}};}
        catch (const std::invalid_argument& e) {return json{{"warning",e.what()}};}
    }
    if (op=="serviceSas" || op=="delegationSas") {
        auto q=args.at("fields").get<properties>();
        auto message=blob_sas_message(args.at("account").get<string>(),args.at("path").get<string>(),q,op=="delegationSas");
        return json::array({signature(message,unbase64(args.at("key").get<string>())),message});
    }
    if (op=="tagQuery") return describe_tags(args.at("query").get<string>(),!args.contains("header"));
    if (op=="filterTokens") return filter_tokens(args.at("query").get<string>());
    if (op=="filterTree") {
        string tree;
        compile_filter(args.at("query").get<string>(),&tree);
        return tree;
    }
    if (op=="filterMatch") return compile_filter(args.at("query").get<string>()).matches(args.at("row"));
    if (op=="queueError") {
        auto response=queue_failure(args.at("method").get<string>(),args.at("id").get<string>(),
            std::runtime_error(args.at("message").get<string>()));
        return json{{"status",response.status},{"headers",response.headers},{"body",response.body}};
    }
    if (op=="headers") {
        auto result=json::object();
        for (auto name:{"ifMatch","ifNoneMatch"}) {
            auto tags=condition_tags(args.value(name,""));
            if (!tags.empty()) result[name]=tags;
        }
        for (auto name:{"ifModifiedSince","ifUnmodifiedSince"})
            if (auto date=seconds(args,name)) result[name]=*date*1000;
        if (args.contains("ifTags")) result["ifTags"]=args.at("ifTags");
        return result;
    }
    if (op=="resource") {
        auto r=resource_state(args.value("committed",false),args.value("etag",""),seconds(args,"lastModified").value_or(0));
        if (!r) return json{{"exist",false}};
        return json{{"exist",true},{"etag",r->tag},{"lastModified",r->modified*1000}};
    }
    if (op=="read" || op=="write") {
        const auto& h=args.at("headers");
        const auto& r=args.at("resource");
        conditions_spec spec{h.value("ifMatch",std::vector<string>{}),h.value("ifNoneMatch",std::vector<string>{}),
            seconds(h,"ifModifiedSince"),seconds(h,"ifUnmodifiedSince")};
        std::optional<condition_resource> target;
        if (r.at("exist")) target=condition_resource{r.at("etag").get<string>(),seconds(r,"lastModified").value()};
        validate_conditions(spec,target,op=="read");
        return nullptr;
    }
    if (op=="metadata") {
        const auto& pairs=args.at("headers");
        http_request req;
        for (size_t i=0;i<pairs.size();i+=2)
            req.fields.emplace_back(pairs.at(i).get<string>(),pairs.at(i+1).get<string>());
        record row;
        set_metadata(req,row);
        json result;
        for (auto& [name,value]:row.fields) result[name.substr(10)]=value;
        return result;
    }
    if (op=="blank") return blank(args.contains("value") && args.at("value").is_string()?args.at("value").get<string>():"");
    if (op=="date") {
        std::variant<std::monostate,string,int64_t> input;
        if (args.contains("instant")) input=args.at("instant").get<int64_t>();
        if (auto it=args.find("value");it!=args.end() && it->is_string()) input=it->get<string>();
        auto result=blob_date(input);
        if (result) return *result;
        return nullptr;
    }
    if (op=="timestamp") return valid_version(args.at("value").get<string>());
    if (op=="crc" || op=="md5" || op=="streamCrc" || op=="validate") {
        http_request req;
        if (auto it=args.find("expected");it!=args.end()) {
            if (it->contains("md5")) req.fields.emplace_back("Content-MD5",it->at("md5").get<string>());
            if (it->contains("crc64")) req.fields.emplace_back("x-ms-content-crc64",it->at("crc64").get<string>());
        }
        std::vector<string> chunks;
        for (const auto& chunk:args.at("chunks")) chunks.push_back(unbase64(chunk.get<string>()));
        auto [md5,crc]=blob_checksums(req,chunks);
        return json{{"md5",md5},{"crc64",crc}};
    }
    for (auto name:{"header","path","int64","present","encode","boundary","decode"})
        if (op==name) return table_request(op,args);
    throw std::runtime_error("Unknown native operation");
}

int main(int argc,char** argv) {
    try {
        std::optional<cardio::dispatcher_host> dispatcher;
        std::optional<io_engine> io;
        std::optional<storage> store;
        if (argc>1) {
            dispatcher.emplace();
            io.emplace(64);
            store.emplace(*io);
            auto init=store->restore(argc>2?argv[2]:"","extent");
            dispatcher->park();
            if (!init.try_result()) throw std::runtime_error("Incomplete extent initialization");
        }
        string line;
        while (std::getline(std::cin,line)) {
            auto request=json::parse(line);
            json reply={{"id",request.at("id")},{"op",request.at("op")}};
            try {
                auto op=request.at("op").get<string>();
                if (store) {
                    auto operation=extent_operation(*store,op,request.at("args"));
                    dispatcher->park();
                    auto result=operation.try_result();
                    if (!result) throw std::runtime_error("Incomplete extent operation");
                    if (result->is_object() && result->contains("interrupted"))
                        throw http_error{400,result->at("interrupted").get<string>()};
                    reply["result"]=*result;
                } else reply["result"]=invoke(op,request.at("args"));
            } catch (const std::invalid_argument& e) {
                reply["error"]={{"storageErrorMessage",e.what()}};
            } catch (const http_error& e) {
                reply["error"]={{"statusCode",e.status},{"storageErrorCode",e.code},
                    {"storageErrorMessage",e.detail.empty()?condition_message(e.code):e.detail}};
            }
            std::cout<<reply.dump()<<std::endl;
        }
    } catch (const std::exception& e) {
        std::cerr<<e.what()<<std::endl;
        return 1;
    }
}
