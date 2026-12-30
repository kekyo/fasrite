#include "conditions.h"
#include "blob.h"
#include "multipart.h"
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

static json invoke(const string& op,const json& args) {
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

int main() {
    try {
        string line;
        while (std::getline(std::cin,line)) {
            auto request=json::parse(line);
            json reply={{"id",request.at("id")},{"op",request.at("op")}};
            try {
                reply["result"]=invoke(request.at("op").get<string>(),request.at("args"));
            } catch (const http_error& e) {
                reply["error"]={{"statusCode",e.status},{"storageErrorCode",e.code},
                    {"storageErrorMessage",condition_message(e.code)}};
            }
            std::cout<<reply.dump()<<std::endl;
        }
    } catch (const std::exception& e) {
        std::cerr<<e.what()<<std::endl;
        return 1;
    }
}
