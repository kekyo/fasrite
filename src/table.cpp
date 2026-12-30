/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include "table.h"
#include "multipart.h"
#include "metrics.h"
#include <algorithm>
#include <charconv>
#include <set>

namespace fasrite {
static const string json_content="Content-Type: application/json;odata=minimalmetadata;charset=utf-8\r\n";

struct table_value {
    entity data;
};

string table_error(const http_error& error,const string& id,const string& prefix) {
    static const properties messages={
        {"ResourceNotFound","The specified resource does not exist."},
        {"TableNotFound","The table specified does not exist."},
        {"TableAlreadyExists","The table specified already exists."},
        {"EntityAlreadyExists","The specified entity already exists."},
        {"UpdateConditionNotSatisfied","The update condition specified in the request was not satisfied."},
        {"InvalidInput","One of the request inputs is not valid."},
        {"PropertyValueTooLarge","The property value exceeds the maximum allowed size."},
        {"RequestBodyTooLarge","The request body is too large and exceeds the maximum permissible limit."},
        {"EntityTooLarge","The entity is larger than the maximum allowed size (1MB)."},
        {"InvalidCorsRequest","A required CORS header is not present."},
        {"CorsPreflightFailure","CORS not enabled or no matching rule found for this request."},
        {"InvalidResourceName","The specified resource name contains invalid characters."},
        {"OutOfRangeInput","One of the request inputs is out of range."},
        {"AuthenticationFailed","Server failed to authenticate the request."},
        {"InvalidDuplicateRow","The batch request contains multiple changes with same row key."}
    };
    auto msg=get(messages,error.code);
    if (msg.empty()) msg=error.code;
    if (!error.detail.empty()) msg+=" "+error.detail;
    entity e;
    e["odata.error"]["code"]=error.code;
    e["odata.error"]["message"]={{"lang","en-US"},{"value",prefix+msg+"\nRequestId:"+id+"\nTime:"+iso_date()}};
    return e.dump();
}

struct table_reply {
    int status=204;
    string headers="DataServiceVersion: 3.0;\r\n";
    string body;

    void json(const context& ctx,int code,const entity& value) {
        status=code;
        string type="minimalmetadata";
        auto accept=ctx.req.get("accept");
        if (accept.find("nometadata")!=string_view::npos) type="nometadata";
        if (accept.find("fullmetadata")!=string_view::npos) type="fullmetadata";
        headers+="Content-Type: application/json;odata="+type+";charset=utf-8\r\n";
        body=value.dump();
    }
};

static entity parse_object(const string& body) {
    auto data=entity::parse(body,nullptr,false);
    if (!data.is_object()) throw http_error{400,"InvalidInput"};
    return data;
}

static string property_string(const entity& data,const string& name) {
    if (!data.contains(name) || !data.at(name).is_string()) throw http_error{400,"InvalidInput"};
    return data.at(name).get<string>();
}

static void validate_name(const string& name) {
    if (lower(name)=="tables") throw http_error{400,"InvalidResourceName"};
    if (name.size()<3 || name.size()>63) throw http_error{400,"OutOfRangeInput"};
    if (!std::isalpha(static_cast<unsigned char>(name.front())) ||
        !std::all_of(name.begin(),name.end(),[](unsigned char c){return std::isalnum(c);}))
        throw http_error{400,"InvalidResourceName"};
}

static string check_key(const string& key) {
    if (key.find_first_of("/\\#?")!=string::npos ||
        std::any_of(key.begin(),key.end(),[](unsigned char ch){return ch<32 || ch==127;}))
        throw http_error{400,"InvalidInput"};
    // U+0080 through U+009F are also disallowed in Table keys.
    for (size_t i=1;i<key.size();++i)
        if (key[i-1]=='\xc2' && static_cast<unsigned char>(key[i])<=0x9f)
            throw http_error{400,"InvalidInput"};
    auto result=ordinal(key);
    if (result.size()>4096) throw http_error{400,"KeyValueTooLarge"};
    return result;
}

static string escape_key(string_view text) {
    string value;
    for (unsigned char c:text) {
        if (c=='\'') value+="''";
        else if (std::isalnum(c) || c=='-' || c=='_' || c=='.' || c=='~') value+=c;
        else {
            value+='%';
            value+="0123456789ABCDEF"[c>>4];
            value+="0123456789ABCDEF"[c&15];
        }
    }
    return value;
}

static string endpoint(const context& ctx) {
    return (ctx.req.encrypted?"https://":"http://")+string(ctx.req.get("host"))+"/"+ctx.account+"/";
}

static bool minimal(const context& ctx) {
    return ctx.req.get("accept").find("nometadata")==string_view::npos;
}

string path_of(const string& name,const entity& e) {
    if (name=="Tables") return "Tables('"+property_string(e,"TableName")+"')";
    return name+"(PartitionKey='"+escape_key(property_string(e,"PartitionKey"))+
        "',RowKey='"+escape_key(property_string(e,"RowKey"))+"')";
}

entity present(const context& ctx,const string& name,const entity& data,const string& etag,bool list) {
    entity output=entity::object();
    auto select=get(ctx.query,"$select");
    auto cols=","+select+",";
    for (auto& [key,v]:data.items()) {
        auto column=key.substr(0,key.find("@odata.type"));
        if (!select.empty() && cols.find(","+column+",")==string::npos) continue;
        if (!minimal(ctx) && key.ends_with("@odata.type")) continue;
        if (key=="Timestamp@odata.type" && ctx.req.get("accept").find("fullmetadata")==string_view::npos) continue;
        output[key]=v;
    }
    if (minimal(ctx)) {
        if (!list) output["odata.metadata"]=endpoint(ctx)+"$metadata#"+name+"/@Element";
        if (!etag.empty()) output["odata.etag"]=etag;
        if (ctx.req.get("accept").find("fullmetadata")!=string_view::npos) {
            auto path=path_of(name,data);
            output["odata.id"]=endpoint(ctx)+path;
            output["odata.type"]=ctx.account+"."+name;
            output["odata.editLink"]=path;
        }
    }
    return output;
}

static table_reply query(const storage& store,const context& ctx,const string& name) {
    bool tables=name=="Tables";
    const auto expression=get(ctx.query,"$filter");
    auto filter=compile_filter(expression);
    // Azurite accepts standalone boolean selectors before validating the tree.
    if (filter.constant && expression!="true" && expression!="false") throw http_error{400,"InvalidInput"};
    auto root=tables?string("t/"):"e/"+lower(name)+"/";
    auto start=root;
    if (tables) start+=lower(get(ctx.query,"nexttablename"));
    else if (ctx.query.contains("nextpartitionkey")) {
        auto next=root+ordinal(unbase64(ctx.query.at("nextpartitionkey")))+"/"+ordinal(unbase64(get(ctx.query,"nextrowkey")));
        start=std::max(start,next);
    }
    size_t limit=1000;
    if (ctx.query.contains("$top")) {
        auto& text=ctx.query.at("$top");
        auto [ptr,ec]=std::from_chars(text.data(),text.data()+text.size(),limit);
        if (ptr!=text.data()+text.size() || ec!=std::errc{}) throw http_error{400,"InvalidInput"};
        limit=std::min<size_t>(limit,1000);
    }
    table_reply reply;
    entity result;
    if (minimal(ctx)) result["odata.metadata"]=endpoint(ctx)+"$metadata#"+name;
    auto& array=result["value"];
    array=entity::array();
    // Maintain one forward cursor even when OR branches overlap. For each
    // partition jump directly to the next candidate or the next partition.
    const auto& windows=filter.windows;
    const bool unrestricted=tables || (windows.size()==1 && windows.front().first_partition.empty() &&
        windows.front().end_partition=="G" && windows.front().first_row.empty() && windows.front().end_row=="G");
    for (auto it=store.rows.lower_bound(start);it!=store.rows.end() && it->first.starts_with(root);) {
        if (!unrestricted) {
            auto key=string_view(it->first).substr(root.size());
            auto pk=key.substr(0,key.find('/')+1);
            auto rk=key.substr(pk.size());
            string seek="G";
            bool candidate=false;
            for (const auto& w:windows) {
                if (pk>=w.end_partition) continue;
                if (pk<w.first_partition) seek=std::min(seek,w.first_partition);
                else if (rk<w.first_row) seek=std::min(seek,string(pk)+w.first_row);
                else if (rk>=w.end_row) seek=std::min(seek,string(pk)+"G");
                else { candidate=true; break; }
            }
            if (!candidate) {
                if (seek=="G") break;
                it=store.rows.lower_bound(root+seek);
                continue;
            }
        }
        if (metrics::enabled) ++metrics::table_scan.calls;
        const auto& f=it->second.fields;
        const auto& data=it->second.decoded->data;
        ++it;
        if (!filter.matches(data)) continue;
        if (array.size()==limit) {
            if (tables) reply.headers+="x-ms-continuation-NextTableName: "+property_string(data,"TableName")+"\r\n";
            else reply.headers+="x-ms-continuation-NextPartitionKey: "+base64(property_string(data,"PartitionKey"))+
                "\r\nx-ms-continuation-NextRowKey: "+base64(property_string(data,"RowKey"))+"\r\n";
            break;
        }
        array.push_back(present(ctx,name,data,get(f,"etag"),true));
    }
    reply.json(ctx,200,result);
    return reply;
}

static std::pair<string,string> parse_keys(string_view args) {
    properties keys;
    while (!args.empty()) {
        while (args.starts_with(' ')) args.remove_prefix(1);
        auto eq=args.find('=');
        if (eq==string_view::npos) throw http_error{400,"InvalidInput"};
        auto name=lower(args.substr(0,eq));
        args.remove_prefix(eq+1);
        if (keys.contains(name)) throw http_error{400,"InvalidInput"};
        keys[name]=quoted_value(args);
        if (args.empty()) break;
        if (!args.starts_with(',')) throw http_error{400,"InvalidInput"};
        args.remove_prefix(1);
    }
    if (keys.size()!=2 || !keys.contains("partitionkey") || !keys.contains("rowkey")) throw http_error{400,"InvalidInput"};
    return {keys.at("partitionkey"),keys.at("rowkey")};
}

static table_reply tables(const storage& store,const context& ctx,const string& body,string_view args,changes& batch) {
    auto& method=ctx.req.method;
    if (method=="GET" && args.empty()) return query(store,ctx,"Tables");
    table_reply reply;
    auto name=method=="POST"?property_string(parse_object(body),"TableName"):quoted_value(args);
    if (!args.empty()) throw http_error{400,"InvalidInput"};
    validate_name(name);
    auto key="t/"+lower(name);
    auto it=store.rows.find(key);
    if (method=="POST") {
        if (it!=store.rows.end()) throw http_error{409,"TableAlreadyExists"};
        record row;
        entity data={{"TableName",name}};
        row.fields["json"]=data.dump();
        row.decoded=std::make_shared<table_value>(data);
        batch[key]=std::move(row);
        reply.headers+="Location: "+endpoint(ctx)+path_of("Tables",data)+"\r\n";
        if (ctx.req.get("prefer")!="return-no-content") reply.json(ctx,201,present(ctx,"Tables",data,{},false));
    } else {
        if (it==store.rows.end()) throw http_error{404,"ResourceNotFound"};
        if (method=="GET") reply.json(ctx,200,present(ctx,"Tables",it->second.decoded->data,{},false));
        else if (method=="DELETE") {
            auto root="e/"+lower(name)+"/";
            for (auto pos=store.rows.lower_bound(root);pos!=store.rows.end() && pos->first.starts_with(root);++pos)
                batch[pos->first]=std::nullopt;
            batch[key]=std::nullopt;
        } else throw http_error{405,"MethodNotAllowed"};
    }
    return reply;
}

static table_reply operate(const storage& store,const context& ctx,const string& body,changes& batch,
                           string* group=nullptr,entity* parsed=nullptr) {
    auto& req=ctx.req;
    string method=req.method;
    auto override=req.get("x-http-method");
    if (!override.empty()) {
        if (method!="POST" || (override!="MERGE" && override!="PUT" && override!="DELETE" && override!="PATCH"))
            throw http_error{400,"InvalidInput"};
        method=override;
    }
    string_view path=ctx.path;
    if (path.ends_with('/')) path.remove_suffix(1);
    auto open=path.find('(');
    string name(path.substr(0,open));
    string_view args;
    if (open!=string_view::npos) {
        if (!path.ends_with(')')) throw http_error{400,"InvalidInput"};
        args=path.substr(open+1,path.size()-open-2);
    }
    if (name=="Tables") {
        if (group) throw http_error{400,"InvalidInput"};
        return tables(store,ctx,body,args,batch);
    }
    validate_name(name);
    auto tab=store.rows.find("t/"+lower(name));
    if (tab==store.rows.end()) throw http_error{404,"TableNotFound"};
    if (!group && get(ctx.query,"comp")=="acl") {
        table_reply acl;
        if (method=="PUT") {
            auto row=tab->second;
            set_acl(row,body,"raud");
            batch[tab->first]=std::move(row);
        } else if (method=="GET") {
            acl.status=200;
            acl.headers+="Content-Type: application/xml\r\n";
            acl.body=get(tab->second.fields,"@acl");
            if (acl.body.empty()) acl.body="<SignedIdentifiers/>";
        } else throw http_error{405,"MethodNotAllowed"};
        return acl;
    }
    if (method=="GET" && group) throw http_error{400,"InvalidInput"};
    if (method=="GET" && args.empty()) return query(store,ctx,name);
    bool inserting=method=="POST";
    bool merge=method=="MERGE" || method=="PATCH";
    bool write=inserting || merge || method=="PUT";
    // Delay reporting malformed JSON until the original validation point.
    auto data=!write?entity::object():parsed?std::move(*parsed):parse_object(body);
    if (!data.is_object()) throw http_error{400,"InvalidInput"};
    auto [pk,rk]=inserting?std::pair(property_string(data,"PartitionKey"),property_string(data,"RowKey")):parse_keys(args);
    auto partition="e/"+lower(name)+"/"+check_key(pk)+"/";
    auto key=partition+check_key(rk);
    if (group) {
        if (group->empty()) *group=partition;
        if (*group!=partition) throw http_error{400,"InvalidInput"};
        if (batch.contains(key)) throw http_error{400,"InvalidDuplicateRow"};
    }
    table_reply reply;
    auto it=store.rows.find(key);
    bool exists=it!=store.rows.end();
    auto check=req.get("if-match");
    if (!check.empty() && check!="*" && (check.size()<4 || !lower(check).starts_with("w/\"") ||
        !check.ends_with('"') || check.substr(3,check.size()-4).find('"')!=string_view::npos))
        throw http_error{400,"InvalidInput"};
    if (!exists && (!write || !check.empty())) throw http_error{404,"ResourceNotFound"};
    if (exists && !check.empty() && check!="*" && check!=it->second.fields.at("etag"))
        throw http_error{412,"UpdateConditionNotSatisfied"};
    if (method=="GET") {
        auto& fields=it->second.fields;
        const auto& etag=fields.at("etag");
        reply.headers+="ETag: "+etag+"\r\n";
        reply.json(ctx,200,present(ctx,name,it->second.decoded->data,etag,false));
        return reply;
    }
    if (method=="DELETE") {
        if (check.empty()) throw http_error{400,"InvalidInput"};
        batch[key]=std::nullopt;
        return reply;
    }
    if (!write) throw http_error{405,"MethodNotAllowed"};
    auto row=merge && exists?it->second.decoded->data:entity::object();
    for (auto& [field,value]:data.items()) {
        if (field.starts_with("odata.") || field.ends_with("@odata.type") || field=="Timestamp") continue;
        if (value.is_null()) {
            auto annotation=data.find(field+"@odata.type");
            if (annotation!=data.end() && (*annotation=="Edm.Double" || *annotation=="Edm.DateTime"))
                throw http_error{400,"InvalidInput"};
            continue;
        }
        if (field.empty() || field.size()>255 || field.find_first_of("-/\\#?")!=string::npos)
            throw http_error{400,"PropertyNameInvalid"};
        string type=field+"@odata.type";
        if (data.contains(type) && !data.at(type).is_string()) throw http_error{400,"InvalidInput"};
        if (value.is_string() && data.contains(type)) {
            auto input=value.get<string>();
            if (data.at(type)=="Edm.Boolean" && (input=="true" || input=="false")) value=input=="true";
            if (data.at(type)=="Edm.Int32") {
                int32_t number{};
                auto [end,err]=std::from_chars(input.data(),input.data()+input.size(),number);
                if (err!=std::errc{} || end!=input.data()+input.size()) throw http_error{400,"InvalidInput"};
                value=number;
            }
        }
        validate_property(data,field);
        row[field]=value;
        if (data.contains(type)) row[type]=data.at(type);
        else row.erase(type);
    }
    if (inserting && exists) throw http_error{409,"EntityAlreadyExists"};
    row["PartitionKey"]=pk;
    row["RowKey"]=rk;
    auto timestamp=iso_date();
    row["Timestamp"]=timestamp;
    row["Timestamp@odata.type"]="Edm.DateTime";
    size_t properties=0;
    for (auto& [field,value]:row.items()) if (!field.ends_with("@odata.type")) ++properties;
    if (properties>255) throw http_error{400,"TooManyProperties"};
    auto etag="W/\"datetime'"+escape_key(timestamp)+"'\"";
    record saved;
    saved.fields["json"]=row.dump();
    if (saved.fields.at("json").size()>1024*1024) throw http_error{400,"EntityTooLarge"};
    saved.fields["etag"]=etag;

    reply.headers+="ETag: "+etag+"\r\n";
    if (inserting) {
        reply.headers+="Location: "+endpoint(ctx)+path_of(name,row)+"\r\n";
        if (req.get("prefer")!="return-no-content") reply.json(ctx,201,present(ctx,name,row,etag,false));
    }
    saved.decoded=std::make_shared<table_value>(std::move(row));
    batch[key]=std::move(saved);
    return reply;
}

string table_part(const string& boundary,const string& id,string_view method,int status,string fields,string_view body) {
    if (!fields.starts_with("DataServiceVersion: ")) fields="DataServiceVersion: 3.0;\r\n"+fields;
    if (method=="GET" && fields.find("Content-Type: ")==string::npos)
        fields+="Content-Type: application/json;odata=minimalmetadata;streaming=true;charset=utf-8\r\n";
    fields+="X-Content-Type-Options: nosniff\r\nCache-Control: no-cache\r\n";
    if (method=="DELETE" && fields.starts_with("DataServiceVersion: 3.0;"))
        fields.replace(0,string_view("DataServiceVersion: 3.0;").size(),"DataServiceVersion: 1.0;");
    if (auto location=fields.find("Location: ");location!=string::npos) {
        auto end=fields.find("\r\n",location);
        fields+="DataServiceId: "+fields.substr(location+10,end-location-10)+"\r\n";
    }
    return response_part(boundary,id,status,fields,body);
}

struct parsed_batch {
    std::vector<part> parts;
    std::vector<entity> bodies;

    parsed_batch(const http_request& request,const string& body) {
        metrics::timer timer(metrics::table_parse);
        parts=parse_batch(request,body);
        if (parts.size()>100) throw http_error{400,"InvalidInput"};
        bodies.reserve(parts.size());
        for (const auto& item:parts) {
            if (item.body.empty()) bodies.emplace_back();
            else bodies.emplace_back(entity::parse(item.body,nullptr,false));
        }
        timer.finish(body.size());
        if (metrics::enabled) metrics::table_rows.calls+=parts.size();
    }
};

static table_reply transaction(const storage& store,const context& ctx,parsed_batch& parsed,changes& batch) {
    const auto& parts=parsed.parts;
    string outer="batchresponse_"+identifier(),inner="changesetresponse_"+identifier();
    string group,payload;
    const bool read=parts.size()==1 && parts.front().request.method=="GET";
    const auto& boundary=read?outer:inner;
    for (size_t i=0;i<parts.size();++i) {
        auto& part=parts[i];
        auto id=part.id.empty()?std::to_string(i+1):part.id;
        try {
            context nested(part.request,"table");
            if (nested.account!=ctx.account) throw http_error{403,"AuthorizationFailure"};
            auto reply=operate(store,nested,part.body,batch,read?nullptr:&group,&parsed.bodies[i]);
            payload+=table_part(boundary,id,part.request.method,reply.status,std::move(reply.headers),reply.body);
        } catch (const http_error& failure) {
            batch.clear();
            payload=response_part(boundary,id,failure.status,json_content,
                table_error(failure,ctx.id,std::to_string(i)+":"));
            break;
        }
    }
    table_reply reply;
    reply.status=202;
    reply.headers+="Content-Type: multipart/mixed; boundary="+outer+"\r\n";
    if (!read) payload="--"+outer+"\r\nContent-Type: multipart/mixed; boundary="+inner+"\r\n\r\n"+
        payload+"--"+inner+"--\r\n";
    reply.body=payload+"--"+outer+"--\r\n";
    return reply;
}

static promise<void> serve_table(storage& store,const context& ctx,body_reader& in,response_writer& out) {
    auto body=co_await read_text(in);
    std::optional<parsed_batch> parsed;
    if (ctx.path=="$batch" && ctx.req.method=="POST") parsed.emplace(ctx.req,body);
    table_reply reply;
    co_await store.transact([&](changes& batch) {
        reply=parsed?transaction(store,ctx,*parsed,batch):operate(store,ctx,body,batch);
    });
    co_await out.reply(reply.status,reply.body,ctx.common+reply.headers);
}

handler table_service(storage& store) {
    for (auto& [key,row]:store.rows) {
        if (key.starts_with("e/") || key.starts_with("t/"))
            row.decoded=std::make_shared<table_value>(entity::parse(row.fields.at("json")));
    }
    return azure_service(store,[&store](const context& ctx,body_reader& in,response_writer& out) {
        return serve_table(store,ctx,in,out);
    },"table");
}
} // namespace fasrite
