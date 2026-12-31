/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include "azure.h"
#include <libxml/parser.h>
#include <algorithm>
#include <charconv>

namespace fasrite {
void set_acl(record& row,const string& body,string_view allowed) {
    std::erase_if(row.fields,[](auto& f){return f.first.starts_with("@acl");});
    if (body.empty()) return;
    if (body.find("<!DOCTYPE")!=string::npos) throw http_error{400,"InvalidXmlDocument"};
    std::unique_ptr<xmlDoc,decltype(&xmlFreeDoc)> doc(
        xmlReadMemory(body.data(),body.size(),nullptr,"UTF-8",XML_PARSE_NONET|XML_PARSE_NOERROR|XML_PARSE_NOWARNING),xmlFreeDoc);
    auto root=doc?xmlDocGetRootElement(doc.get()):nullptr;
    if (!root || doc->intSubset || doc->extSubset || !xmlStrEqual(root->name,BAD_CAST "SignedIdentifiers"))
        throw http_error{400,"InvalidXmlDocument"};
    auto text=[](xmlNode* node,const char* key)->string {
        for (auto field=node->children;field;field=field->next) {
            if (!xmlStrEqual(field->name,BAD_CAST key)) continue;
            std::unique_ptr<xmlChar,xmlFreeFunc> value(xmlNodeGetContent(field),xmlFree);
            if (value) return string(reinterpret_cast<const char*>(value.get()));
        }
        return {};
    };
    int count=0;
    for (auto node=root->children;node;node=node->next) {
        if (node->type!=XML_ELEMENT_NODE) continue;
        auto id=text(node,"Id");
        auto key="@acl/"+id+'\0';
        if (!xmlStrEqual(node->name,BAD_CAST "SignedIdentifier") || ++count>5 || id.empty() || id.size()>64 ||
            row.fields.contains(key)) throw http_error{400,"InvalidXmlDocument"};
        row.fields[key]=id;
        for (auto entry=node->children;entry;entry=entry->next) {
            if (!xmlStrEqual(entry->name,BAD_CAST "AccessPolicy")) continue;
            auto perms=text(entry,"Permission");
            if (perms.find_first_not_of(allowed)!=string::npos) throw http_error{400,"InvalidXmlDocument"};
            row.fields[key+"sp"]=perms;
            row.fields[key+"st"]=text(entry,"Start");
            row.fields[key+"se"]=text(entry,"Expiry");
        }
    }
    row.fields["@acl"]=body;
}

static bool matches(string_view list,string_view value) {
    while (!list.empty()) {
        auto comma=list.find(',');
        auto item=list.substr(0,comma);
        while (!item.empty() && item.front()==' ') item.remove_prefix(1);
        if (item.starts_with("*.") && lower(value).ends_with(lower(item.substr(1)))) return true;
        if (item==value || (item.ends_with('*') && value.starts_with(item.substr(0,item.size()-1)))) return true;
        if (comma==string_view::npos) break;
        list.remove_prefix(comma+1);
    }
    return false;
}

static record service_config(string text) {
    if (text.find("<!DOCTYPE")!=string::npos) throw http_error{400,"InvalidXmlDocument"};
    std::unique_ptr<xmlDoc,decltype(&xmlFreeDoc)> doc(
        xmlReadMemory(text.data(),text.size(),nullptr,"UTF-8",XML_PARSE_NONET|XML_PARSE_NOERROR|XML_PARSE_NOWARNING),xmlFreeDoc);
    auto root=doc?xmlDocGetRootElement(doc.get()):nullptr;
    if (!root || doc->intSubset || doc->extSubset || !xmlStrEqual(root->name,BAD_CAST "StorageServiceProperties"))
        throw http_error{400,"InvalidXmlDocument"};
    record row;
    int index=0;
    for (auto list=root->children;list;list=list->next) {
        if (!xmlStrEqual(list->name,BAD_CAST "Cors")) continue;
        for (auto rule=list->children;rule;rule=rule->next) {
            if (!xmlStrEqual(rule->name,BAD_CAST "CorsRule")) continue;
            if (++index>5) throw http_error{400,"InvalidXmlDocument"};
            for (auto entry=rule->children;entry;entry=entry->next) {
                if (entry->type!=XML_ELEMENT_NODE) continue;
                std::unique_ptr<xmlChar,xmlFreeFunc> value(xmlNodeGetContent(entry),xmlFree);
                if (!value) throw http_error{400,"InvalidXmlDocument"};
                string content(reinterpret_cast<char*>(value.get()));
                if (content.find_first_of("\r\n")!=string::npos) throw http_error{400,"InvalidXmlDocument"};
                row.fields[std::to_string(index)+reinterpret_cast<const char*>(entry->name)]=content;
            }
        }
    }
    row.fields["xml"]=std::move(text);
    return row;
}

static string cors(const record& config,const http_request& req,bool preflight) {
    auto origin=req.get("origin");
    auto method=preflight?req.get("access-control-request-method"):string_view(req.method);
    auto headers=req.get("access-control-request-headers");
    if (origin.empty() || method.empty()) {
        if (preflight) throw http_error{400,"InvalidCorsRequest"};
        return {};
    }
    for (int i=1;i<=5;++i) {
        auto field=[&](const char* name){return get(config.fields,std::to_string(i)+name);};
        auto allowed=field("AllowedOrigins");
        if (!matches(allowed,origin) || !matches(field("AllowedMethods"),method)) continue;
        bool valid=true;
        for (auto rest=headers;!rest.empty();) {
            auto comma=rest.find(',');
            auto name=rest.substr(0,comma);
            while (name.starts_with(' ')) name.remove_prefix(1);
            valid &= matches(lower(field("AllowedHeaders")),lower(name));
            if (comma==string_view::npos) break;
            rest.remove_prefix(comma+1);
        }
        if (!valid) continue;
        auto result="Access-Control-Allow-Origin: "+(allowed=="*"?string("*"):string(origin))+"\r\n";
        if (allowed!="*") result+="Access-Control-Allow-Credentials: true\r\nVary: Origin\r\n";
        if (preflight) {
            result+="Access-Control-Allow-Methods: "+string(method)+"\r\nAccess-Control-Allow-Headers: "+
                string(headers)+"\r\nAccess-Control-Max-Age: "+field("MaxAgeInSeconds")+"\r\n";
        } else result+="Access-Control-Expose-Headers: "+field("ExposedHeaders")+"\r\n";
        return result;
    }
    if (preflight) throw http_error{403,"CorsPreflightFailure"};
    return config.fields.contains("1AllowedOrigins")?"Vary: Origin\r\n":"";
}

promise<bool> handle_control(storage& store,context& ctx,body_reader& in,response_writer& out) {
    auto& req=ctx.req;
    auto it=store.rows.find("@service");
    bool preflight=req.method=="OPTIONS";
    if (preflight || !req.get("origin").empty()) {
        if (it!=store.rows.end()) ctx.common+=cors(it->second,req,preflight);
        else if (preflight) throw http_error{403,"CorsPreflightFailure"};
        if (preflight) {
            co_await read_text(in);
            co_await out.reply(200,{},ctx.common);
            co_return true;
        }
    }
    auto comp=get(ctx.query,"comp");
    if (comp=="stats" && ctx.path.empty() && req.method=="GET") {
        if (!ctx.secondary) throw http_error{400,"InvalidQueryParameterValue"};
        co_await read_text(in);
        auto body="<StorageServiceStats><GeoReplication><Status>live</Status><LastSyncTime>"+
            http_date()+"</LastSyncTime></GeoReplication></StorageServiceStats>";
        co_await out.reply(200,body,ctx.common+"Content-Type: application/xml\r\n");
        co_return true;
    }
    if (comp=="properties" && get(ctx.query,"restype")=="service" && ctx.path.empty()) {
        auto text=co_await read_text(in);
        if (req.method=="GET") {
            auto found=store.rows.find("@service");
            string body=found==store.rows.end()?
                "<StorageServiceProperties><Logging><Version>1.0</Version><Delete>false</Delete><Read>false</Read><Write>false</Write>"
                "<RetentionPolicy><Enabled>false</Enabled></RetentionPolicy></Logging><Cors/></StorageServiceProperties>":found->second.fields.at("xml");
            co_await out.reply(200,body,ctx.common+"Content-Type: application/xml\r\n");
        } else if (req.method=="PUT") {
            co_await store.transact([&](changes& batch) {
                batch["@service"]=service_config(std::move(text));
            });
            co_await out.reply(202,{},ctx.common);
        } else throw http_error{405,"UnsupportedHttpVerb"};
        co_return true;
    }
    if (comp=="properties" && get(ctx.query,"restype")=="account" && (req.method=="GET" || req.method=="HEAD")) {
        co_await read_text(in);
        co_await out.reply(200,{},ctx.common+"x-ms-sku-name: Standard_RAGRS\r\nx-ms-account-kind: StorageV2\r\nx-ms-is-hns-enabled: false\r\n");
        co_return true;
    }
    co_return false;
}
} // namespace fasrite
