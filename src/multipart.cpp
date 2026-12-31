/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include "multipart.h"
#include <set>

namespace fasrite {
static string_view take(string_view& input,string_view sep) {
    auto end=input.find(sep);
    auto result=input.substr(0,end);
    input=end==string_view::npos?string_view{}:input.substr(end+sep.size());
    return result;
}

static string_view trim(string_view value) {
    auto start=value.find_first_not_of(" \t");
    if (start==string_view::npos) return {};
    return value.substr(start,value.find_last_not_of(" \t")-start+1);
}

headers batch_headers(string_view& body) {
    headers result;
    while (!body.empty()) {
        auto line=take(body,"\r\n");
        if (line.empty()) break;
        if (line.find(':')==string::npos || line.find_first_of("\r\n")!=string::npos)
            throw http_error{400,"InvalidInput"};
        auto name=take(line,":");
        result.emplace_back(trim(name),trim(line));
    }
    return result;
}

string_view batch_newline(string_view text) {
    return text.substr(0,text.find('\n')).ends_with('\r')?"\r\n":"\n";
}

string_view batch_target(string_view uri) {
    if (uri.starts_with("http://") || uri.starts_with("https://")) {
        auto pos=uri.find('/',uri.find("://")+3);
        if (pos==string_view::npos) throw http_error{400,"InvalidInput"};
        uri.remove_prefix(pos);
    }
    return uri;
}

string batch_boundary(string_view type) {
    if (lower(trim(take(type,";")))!="multipart/mixed") throw http_error{400,"InvalidHeaderValue"};
    string boundary;
    while (!type.empty()) {
        auto param=take(type,";");
        if (lower(trim(take(param,"=")))!="boundary") continue;
        if (!boundary.empty()) throw http_error{400,"InvalidInput"};
        param=trim(param);
        if (param.size()>=2 && param.front()=='"' && param.back()=='"') param=param.substr(1,param.size()-2);
        if (param.empty() || param.size()>128) throw http_error{400,"InvalidHeaderValue"};
        boundary="--"+string(param);
    }
    if (boundary.empty()) throw http_error{400,"InvalidHeaderValue"};
    return boundary;
}

static std::vector<part> parse_parts(const http_request& outer,string_view text,bool nested) {
    while (text.starts_with("\r\n")) text.remove_prefix(2);
    auto boundary=batch_boundary(outer.get("content-type"));
    std::vector<part> result;
    std::set<string> seen;
    while (text.starts_with(boundary)) {
        text.remove_prefix(boundary.size());
        if (text.starts_with("--")) {
            if (!result.empty()) return result;
            break;
        }
        if (!text.starts_with("\r\n")) break;
        text.remove_prefix(2);
        auto size=text.find("\r\n"+boundary);
        if (size==string_view::npos) break;
        auto fragment=text.substr(0,size+2);
        text.remove_prefix(size+2);
        part item;
        http_request envelope;
        envelope.fields=batch_headers(fragment);
        if (lower(envelope.get("content-type")).starts_with("multipart/mixed")) {
            if (nested || !result.empty() || !text.starts_with(boundary+"--")) throw http_error{400,"InvalidInput"};
            auto inner=parse_parts(envelope,fragment,true);
            for (auto& sub:inner) {
                sub.request.encrypted=outer.encrypted;
                sub.request.oauth=outer.oauth;
                sub.request.peer=outer.peer;
                sub.request.loose=outer.loose;
                sub.request.path_style=outer.path_style;
            }
            return inner;
        }
        item.id=envelope.get("content-id");
        if (!item.id.empty() && !seen.insert(item.id).second) throw http_error{400,"InvalidInput"};
        auto line=take(fragment,"\r\n");
        auto& req=item.request;
        req.method=take(line," ");
        item.uri=take(line," ");
        req.target=batch_target(item.uri);
        if (line!="HTTP/1.1" || req.target.empty()) throw http_error{400,"InvalidInput"};
        req.fields=batch_headers(fragment);
        req.encrypted=outer.encrypted;
        req.oauth=outer.oauth;
        req.peer=outer.peer;
        req.loose=outer.loose;
        req.path_style=outer.path_style;
        if (req.get("host").empty()) req.fields.emplace_back("Host",outer.get("host"));
        if (fragment.ends_with("\r\n")) fragment.remove_suffix(2);
        item.body=fragment;
        result.push_back(std::move(item));
        if (result.size()>256) throw http_error{400,"BatchTooLarge"};
    }
    throw http_error{400,"InvalidInput"};
}

std::vector<part> parse_batch(const http_request& outer,string_view text) {
    // Some Table clients use LF throughout the embedded HTTP messages.
    if (batch_newline(text)=="\n") {
        string normalized;
        normalized.reserve(text.size());
        for (auto c:text) {
            if (c=='\n' && !normalized.ends_with('\r')) normalized+='\r';
            normalized+=c;
        }
        return parse_parts(outer,normalized,false);
    }
    return parse_parts(outer,text,false);
}

string response_part(const string& boundary,const string& id,int status,string_view fields,string_view body) {
    string result=boundary.empty()?"":"--"+boundary+"\r\n";
    result+="Content-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n";
    if (!id.empty()) result+="Content-ID: "+id+"\r\n";
    result+="\r\nHTTP/1.1 "+std::to_string(status);
    result+=status==201?" Created":status==202?" Accepted":status==204?" No Content":
        status==404?" Not Found":status==412?" Precondition Failed":status<300?" OK":" Error";
    result+="\r\n";
    result+=fields;
    if (status!=204 && !boundary.empty()) result+="Content-Length: "+std::to_string(body.size())+"\r\n";
    result+="\r\n";
    result+=body;
    return result+"\r\n";
}
} // namespace fasrite
