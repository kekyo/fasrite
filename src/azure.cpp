/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include "azure.h"
#include "conditions.h"
#include <libxml/parser.h>
#include <openssl/evp.h>
#include <openssl/rand.h>
#include <nlohmann/json.hpp>
#include <algorithm>
#include <array>
#include <charconv>
#include <cmath>
#include <cstdlib>
#include <limits>
#include <stdexcept>

namespace fasrite {

string xml(string_view value) {
    string result;
    for (char c : value) {
        switch (c) {
            case '<': result += "&lt;"; break;
            case '>': result += "&gt;"; break;
            case '&': result += "&amp;"; break;
            case '"': result += "&quot;"; break;
            case '\'': result += "&apos;"; break;
            default: result += c;
        }
    }
    return result;
}

promise<string> read_text(body_reader& in, size_t limit) {
    string result;
    for (;;) {
        auto part = co_await in.next();
        if (part.empty()) co_return result;
        if (result.size()+part.size()>limit) throw http_error{413,"RequestBodyTooLarge"};
        result.append(part);
    }
}

string iso_date(std::chrono::system_clock::time_point instant) {
    const auto seconds = std::chrono::floor<std::chrono::seconds>(instant);
    const auto stamp = std::chrono::system_clock::to_time_t(seconds);
    std::tm tm{};
    gmtime_r(&stamp,&tm);
    char text[32];
    std::strftime(text,sizeof(text),"%Y-%m-%dT%H:%M:%S.",&tm);
    auto fraction = std::chrono::duration_cast<std::chrono::nanoseconds>(instant-seconds).count()/100;
    return text + std::to_string(10000000 + fraction).substr(1) + "Z";
}

string get(const properties& values, string_view name) {
    auto entry = values.find(name);
    return entry == values.end() ? string{} : entry->second;
}

string base64(string_view bytes) {
    if (bytes.size() > INT_MAX / 2) throw std::length_error("Base64 input too long");
    string result(4 * ((bytes.size() + 2) / 3) + 1, '\0');
    auto n = EVP_EncodeBlock(reinterpret_cast<unsigned char*>(result.data()),
        reinterpret_cast<const unsigned char*>(bytes.data()), static_cast<int>(bytes.size()));
    if (n < 0) throw std::runtime_error("Base64 encoding failed");
    result.resize(n);
    return result;
}

string unbase64(const string& text) {
    if (text.empty()) return {};
    if (text.size()%4 || text.size()>INT_MAX) throw http_error{400,"InvalidInput"};
    string value(text.size(),'\0');
    int size=EVP_DecodeBlock(reinterpret_cast<unsigned char*>(value.data()),
        reinterpret_cast<const unsigned char*>(text.data()),text.size());
    if (size<0) throw http_error{400,"InvalidInput"};
    value.resize(size-(text.ends_with("==")?2:text.ends_with("=")?1:0));
    if (base64(value)!=text) throw http_error{400,"InvalidInput"};
    return value;
}

string identifier() {
    unsigned char bytes[16];
    if (RAND_bytes(bytes, sizeof(bytes)) != 1) throw std::runtime_error("Random number generation failed");
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const char digits[] = "0123456789abcdef";
    string result;
    for (int i = 0; i < 16; ++i) {
        if (i == 4 || i == 6 || i == 8 || i == 10) result += '-';
        result += digits[bytes[i] >> 4];
        result += digits[bytes[i] & 15];
    }
    return result;
}

string http_date(time_t time) {
    std::tm tm{};
    gmtime_r(&time, &tm);
    char text[40];
    std::strftime(text, sizeof(text), "%a, %d %b %Y %H:%M:%S GMT", &tm);
    return text;
}

static string decode_component(string_view text,bool filter) {
    string result;
    for (size_t i = 0; i < text.size(); ++i) {
        unsigned char c = text[i];
        if (c == '%') {
            if (i + 2 >= text.size()) throw http_error{400, "InvalidUri"};
            auto begin = text.data() + i + 1;
            const auto parsed = std::from_chars(begin, begin + 2, c, 16);
            if (parsed.ec != std::errc{} || parsed.ptr != begin + 2) throw http_error{400, "InvalidUri"};
            i += 2;
        }
        if (c==0 || c=='\r' || c=='\n' || (!filter && (c<32 || c==127))) throw http_error{400, "InvalidUri"};
        result += static_cast<char>(c);
    }
    return result;
}

string decode(string_view text) {
    return decode_component(text,false);
}

string fields(const record& row) {
    string result;
    for (auto& [name,value] : row.fields) {
        if (!name.starts_with('@')) result += name + ": " + value + "\r\n";
    }
    return result;
}

void set_properties(const http_request& req, record& row) {
    for (auto& [key,value] : req.fields) {
        auto name = lower(key);
        if (!name.starts_with("x-ms-meta-")) continue;
        auto property = name.substr(10);
        if (property.empty() || std::isdigit(static_cast<unsigned char>(property[0])) ||
            !std::all_of(property.begin(), property.end(), [](unsigned char c) {
                return std::isalnum(c) || c == '_';
            })) throw http_error{400, "InvalidMetadata"};
        auto [entry,inserted]=row.fields.try_emplace(key,value);
        if (!inserted) entry->second+=","+value;
    }
}

string metadata_xml(const record& row) {
    string result = "<Metadata>";
    for (auto& [name,value] : row.fields) {
        if (!lower(name).starts_with("x-ms-meta-")) continue;
        auto key = name.substr(10);
        result += "<" + key + ">" + xml(value) + "</" + key + ">";
    }
    return result + "</Metadata>";
}

void set_metadata(const http_request& req, record& row) {
    std::erase_if(row.fields,[](const auto& p){return lower(p.first).starts_with("x-ms-meta-");});
    set_properties(req,row);
}

const std::map<string,std::vector<string>>& accounts() {
    static const auto configured=[] {
        std::map<string,std::vector<string>> result;
        auto env=std::getenv("AZURITE_ACCOUNTS");
        if (!env || !*env) {
            result[string(default_account)]={unbase64("Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==")};
            return result;
        }
        string_view remaining(env);
        while (!remaining.empty()) {
            const auto sep=remaining.find(';');
            auto entry=remaining.substr(0,sep);
            remaining.remove_prefix(sep==string_view::npos?remaining.size():sep+1);
            const auto colon=entry.find(':');
            string name(entry.substr(0,colon));
            if (colon==string_view::npos || name.size()<3 || name.size()>24 ||
                name.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789")!=string::npos || result.contains(name))
                throw std::invalid_argument("Invalid storage account definition");
            auto& keys=result[name];
            entry.remove_prefix(colon+1);
            for (;;) {
                const auto end=entry.find(':');
                string encoded(entry.substr(0,end));
                if (keys.size()==2 || encoded.empty() || encoded.size()>4096)
                    throw std::invalid_argument("Invalid storage account key");
                // Node's Base64 account parser also accepts the unpadded URL alphabet.
                std::replace(encoded.begin(),encoded.end(),'-','+');
                std::replace(encoded.begin(),encoded.end(),'_','/');
                encoded.append((4-encoded.size()%4)%4,'=');
                string key(encoded.size(),'\0');
                auto n=EVP_DecodeBlock(reinterpret_cast<unsigned char*>(key.data()),
                    reinterpret_cast<const unsigned char*>(encoded.data()),encoded.size());
                const int padding=encoded.ends_with("==")?2:encoded.ends_with('=')?1:0;
                n-=padding;
                if (n<=0 || encoded.find('=')<encoded.size()-padding)
                    throw std::invalid_argument("Invalid storage account key");
                key.resize(n);
                keys.push_back(std::move(key));
                if (end==string_view::npos) break;
                entry.remove_prefix(end+1);
            }
        }
        return result;
    }();
    return configured;
}

bool versioning_enabled(const string& json,string_view owner) {
    auto config=nlohmann::json::parse(json,nullptr,false);
    const auto suffix=" for account '"+string(owner)+"'";
    if (config.is_discarded()) throw std::invalid_argument("Invalid JSON in account configuration"+suffix);
    if (!config.is_object()) throw std::invalid_argument("Account configuration must be a JSON object"+suffix);
    auto value=config.find("isBlobVersioningEnabled");
    if (value==config.end()) return false;
    if (!value->is_boolean())
        throw std::invalid_argument("Account configuration value 'isBlobVersioningEnabled' must be a boolean"+suffix);
    return value->get<bool>();
}

string request_account(const http_request& req) {
    auto host=lower(req.get("host"));
    auto dot=host.find('.');
    string name;
    if (!req.path_style && dot!=string::npos && (host.find(".blob.")!=string::npos || host.find(".queue.")!=string::npos ||
        host.find(".table.")!=string::npos || host.substr(dot).starts_with(".localhost"))) name=host.substr(0,dot);
    else if (req.target.starts_with('/')) name=req.target.substr(1,req.target.find_first_of("/?",1)-1);
    if (name.ends_with("-secondary")) name.resize(name.size()-10);
    return name;
}

static string service_headers(string_view service,const string& id) {
    return "Date: " + http_date() + "\r\nx-ms-version: " + (service=="blob"?"2026-10-06":"2026-06-06") + "\r\nx-ms-request-id: " + id + "\r\n";
}

error_response queue_failure(string_view method,const string& id,const std::exception&) {
    // Unexpected errors can contain private file paths. Keep diagnostics off the wire.
    error_response result{500,service_headers("queue",id)+"x-ms-error-code: InternalError\r\n",{}};
    if (method!="HEAD") {
        result.headers+="Content-Type: application/xml\r\n";
        result.body="<Error><Code>InternalError</Code><Message>The server encountered an internal error.\nRequestId:"
            +xml(id)+"\nTime:"+iso_date()+"</Message></Error>";
    }
    return result;
}

context::context(const http_request& request,string_view service) : req(request), account(request_account(request)), id(identifier()) {
    if (!accounts().contains(account)) throw http_error{404,"ResourceNotFound"};
    string_view target(req.target);
    auto q = target.find('?');
    raw_path = target.substr(0,q);
    auto host = lower(req.get("host"));
    secondary=!req.path_style && host.starts_with(string(account)+"-secondary.");
    if (!req.path_style && (secondary || host.starts_with(string(account) + "."))) path = decode(string_view(raw_path).substr(1));
    else {
        auto prefix = "/" + string(account);
        if (raw_path==prefix+"-secondary" || raw_path.starts_with(prefix+"-secondary/")) {
            secondary=true;
            raw_path.erase(prefix.size(),10);
        }
        if (raw_path != prefix && !raw_path.starts_with(prefix + "/")) throw http_error{404, "ResourceNotFound"};
        if (raw_path != prefix) path = decode(string_view(raw_path).substr(prefix.size()+1));
    }
    if (service=="table" && path.ends_with('/')) path.pop_back();
    if (service=="blob") std::replace(path.begin(),path.end(),'\\','/');
    if (q != string::npos) {
        target.remove_prefix(q+1);
        while (!target.empty()) {
            auto end = target.find('&');
            auto part = target.substr(0, end);
            auto eq = part.find('=');
            string name = lower(decode(part.substr(0,eq)));
            string value(eq == string::npos ? "" : part.substr(eq+1));
            std::replace(value.begin(), value.end(), '+', ' ');
            if (query.contains(name) && name=="sig") duplicate_signature=true;
            query[name] = decode_component(value,service=="table" && name=="$filter");
            if (end == string::npos) break;
            target.remove_prefix(end+1);
        }
    }
    common=service_headers(service,id);
    auto client = req.get("x-ms-client-request-id");
    if (!client.empty()) common += "x-ms-client-request-id: " + string(client) + "\r\n";
}

string signature(string_view text,string_view key) {
    unsigned char mac[32];
    size_t n = 0;
    if (!EVP_Q_mac(nullptr, "HMAC", nullptr, "SHA256", nullptr, key.data(), key.size(),
        reinterpret_cast<const unsigned char*>(text.data()), text.size(), mac, sizeof(mac), &n))
        throw std::runtime_error("Signing failed");
    return base64({reinterpret_cast<const char*>(mac), n});
}

// Public, deterministic seed used by the reference emulator for local tests.
static string delegation_key(const string& fields) {
    return signature(fields,"azurite-user-delegation-signing-seed-v1");
}

static bool matches_signature(string_view actual,string_view expected) {
    return actual.size()==expected.size() && CRYPTO_memcmp(actual.data(),expected.data(),actual.size())==0;
}

static bool signed_by(const string& account,string_view message,string_view actual) {
    for (auto& key:accounts().at(account))
        if (matches_signature(actual,signature(message,key))) return true;
    return false;
}

static time_t sas_date(const string& date) {
    std::tm tm{};
    auto end=strptime(date.c_str(),"%Y-%m-%dT%H:%M:%S",&tm);
    if (!end) throw http_error{403,"AuthenticationFailed"};
    if (*end=='.') {
        ++end;
        while (*end>='0' && *end<='9') ++end;
    }
    if (string_view(end)!="Z") throw http_error{403,"AuthenticationFailed"};
    return timegm(&tm);
}

static bool permitted_ip(string_view spec,string_view peer) {
    auto parse=[](string_view address) {
        uint32_t ip=0;
        for (int i=0;i<4;++i) {
            unsigned part{};
            auto end=address.data()+address.size();
            auto [ptr,ec]=std::from_chars(address.data(),end,part);
            if (ec!=std::errc{} || part>255 || (i==3?ptr!=end:ptr==end || *ptr!='.'))
                throw http_error{403,"AuthorizationSourceIPMismatch"};
            ip=ip*256+part;
            if (i!=3) address.remove_prefix(ptr-address.data()+1);
        }
        return ip;
    };
    auto sep=spec.find('-');
    if (sep==string_view::npos) return spec==peer;
    const auto ip=parse(peer);
    return parse(spec.substr(0,sep))<=ip && parse(spec.substr(sep+1))>=ip;
}

bool basic_oauth(string_view level) {
    if (lower(level)!="basic") throw std::invalid_argument("Unknown OAuth level");
    return true;
}

string blob_sas_message(string_view account,string_view path,const properties& q,bool delegated) {
    auto query=[&](string_view name){return get(q,name);};
    if ((delegated || query("si").empty()) && (query("sp").empty() || query("se").empty()))
        throw http_error{403,"AuthenticationFailed","Must provide 'permissions' and 'expiryTime'"};
    auto resource=query("sr"),version=query("sv");
    if (resource=="c") path=path.substr(0,path.find('/'));
    string message=query("sp")+"\n"+query("st")+"\n"+query("se")+"\n/blob/"+string(account)+"/"+string(path);
    if (delegated) {
        for (auto name: {"skoid","sktid","skt","ske","sks","skv"}) message+="\n"+query(name);
        if (version>="2020-02-10") for (auto name: {"saoid","suoid","scid"}) message+="\n"+query(name);
        if (version>="2025-07-05") for (auto name: {"skdutid","sduoid"}) message+="\n"+query(name);
    } else message+="\n"+query("si");
    for (auto name: {"sip","spr","sv"}) message+="\n"+query(name);
    if (version>="2018-11-09") message+="\n"+resource+"\n"+query(resource=="bv"?"versionid":"snapshot");
    if (version>="2020-12-06") message+="\n"+query("ses");
    if (delegated && version>="2026-04-06") message+="\n\n";
    for (auto name: {"rscc","rscd","rsce","rscl","rsct"}) message+="\n"+query(name);
    return message;
}

static void check_sas(const context& ctx,string_view service,const storage& store) {
    const auto& account=ctx.account;
    const auto& q=ctx.query;
    auto query=[&](string_view name){return get(q,name);};
    auto version=query("sv");
    auto permissions=query("sp");
    auto resource=query("sr");
    auto kind=query("restype");
    auto comp=query("comp");
    bool account_sas=q.contains("ss");
    const bool delegated=q.contains("skoid");
    string key;
    if (delegated && (account_sas || service!="blob" || !ctx.req.oauth || !ctx.req.encrypted ||
        q.contains("si") || query("sks")!="b" || query("skoid").empty() || query("sktid").empty() ||
        query("skv").empty() || version<"2018-11-09" || q.contains("srh") || q.contains("srq")))
        throw http_error{403,"AuthenticationFailed"};
    if (version.empty() || (account_sas && q.contains("si")))
        throw http_error{403,"AuthenticationFailed"};
    string message;
    if (account_sas) {
        message=string(account)+"\n";
        for (auto name: {"sp","ss","srt","st","se","sip","spr","sv"}) message+=query(name)+"\n";
        if (version>="2020-12-06") message+=query("ses")+"\n";
        auto type=comp=="batch"?'o':ctx.path.empty()?'s':kind=="container"?'c':'o';
        if (service=="queue" && !ctx.path.empty()) type=ctx.path.find('/')==string::npos?'c':'o';
        if (service=="table") type=ctx.path.empty()?'s':ctx.path.starts_with("Tables")?'c':'o';
        if (query("ss").find(service.front())==string::npos) throw http_error{403,"AuthorizationServiceMismatch"};
        if (query("srt").find(type)==string::npos)
            throw http_error{403,"AuthorizationResourceTypeMismatch"};
    } else if (service=="table") {
        auto name=lower(ctx.path.substr(0,ctx.path.find('(')));
        if (name.empty() || name=="tables" || name=="$batch" || (!query("tn").empty() && name!=lower(query("tn"))) ||
            q.contains("spk") || q.contains("srk") || q.contains("epk") || q.contains("erk"))
            throw http_error{403,"AuthorizationResourceTypeMismatch"};
        message=permissions+"\n"+query("st")+"\n"+query("se")+"\n/table/"+string(account)+"/"+name;
        for (auto key: {"si","sip","spr","sv","spk","srk","epk","erk"}) message+="\n"+query(key);
    } else if (service=="queue") {
        if (ctx.path.empty()) throw http_error{403,"AuthorizationResourceTypeMismatch"};
        message=permissions+"\n"+query("st")+"\n"+query("se")+"\n/queue/"+string(account)+"/"+ctx.path.substr(0,ctx.path.find('/'));
        for (auto name: {"si","sip","spr","sv"}) message+="\n"+query(name);
    } else {
        if (resource!="c" && resource!="b" && resource!="bs" && resource!="bv")
            throw http_error{403,"AuthenticationFailed"};
        if (ctx.path.empty() || (resource!="c" && (kind=="container" || ctx.path.find('/')==string::npos)) ||
            (resource=="bs" && !q.contains("snapshot")) || (resource=="bv" && !q.contains("versionid")))
            throw http_error{403,"AuthorizationResourceTypeMismatch"};
        if (delegated) {
            const auto now=std::time(nullptr);
            if (now<sas_date(query("skt")) || now>=sas_date(query("ske"))) throw http_error{403,"AuthenticationFailed"};
            string fields=query("skoid");
            for (auto name: {"sktid","skt","ske","sks","skv"}) fields+="\n"+query(name);
            key=unbase64(delegation_key(fields));
        }
        message=blob_sas_message(account,ctx.path,q,delegated);
    }
    if (!(delegated?matches_signature(query("sig"),signature(message,key)):signed_by(account,message,query("sig"))))
        throw http_error{403,"AuthenticationFailed"};
    auto start=query("st"),end=query("se");
    if (q.contains("si")) {
        auto name=ctx.path.substr(0,ctx.path.find('/'));
        auto key=service=="table"?"t/"+lower(ctx.path.substr(0,ctx.path.find('('))):(service=="queue"?"q/":"c/")+name;
        auto found=store.rows.find(key);
        auto prefix="@acl/"+query("si")+'\0';
        if (found==store.rows.end() || !found->second.fields.contains(prefix)) throw http_error{403,"AuthenticationFailed"};
        auto apply=[&](const string& field,string& target){
            auto stored=get(found->second.fields,prefix+field);
            if (stored.empty()) return;
            if (!target.empty()) throw http_error{403,"AuthenticationFailed"};
            target=stored;
        };
        apply("sp",permissions);
        apply("st",start);
        apply("se",end);
    }
    const auto now=std::time(nullptr);
    if (permissions.empty() || end.empty() || now>=sas_date(end) || (!start.empty() && now<sas_date(start)))
        throw http_error{403,"AuthenticationFailed"};
    if (q.contains("sip") && !permitted_ip(query("sip"),ctx.req.peer)) throw http_error{403,"AuthorizationSourceIPMismatch"};
    if (q.contains("spr") && query("spr")!="https,http" && !(ctx.req.encrypted && query("spr")=="https"))
        throw http_error{403,"AuthorizationProtocolMismatch"};
    const auto& method=ctx.req.method;
    if (service=="table") {
        if (!ctx.req.get("x-http-method").empty() || ctx.path=="$batch" || comp=="acl")
            throw http_error{403,"AuthorizationPermissionMismatch"};
        bool management=ctx.path.empty() || ctx.path.starts_with("Tables");
        string required=method=="GET"?(ctx.path=="Tables"?"l":"r"):method=="DELETE"?"d":
            management?"w":method=="POST"?"a":"u";
        if (required.find_first_not_of(permissions)!=string::npos) throw http_error{403,"AuthorizationPermissionMismatch"};
        return;
    }
    if (service=="queue") {
        string required;
        if (ctx.path.ends_with("/messages")) {
            if (method=="POST") required="a";
            else if (method=="GET") required=query("peekonly")=="true"?"r":"p";
            else if (method=="DELETE" && account_sas) required="d";
        } else if (ctx.path.find("/messages/")!=string::npos) {
            if (method=="PUT") required="u";
            if (method=="DELETE") required="p";
        } else if (comp=="metadata" && (method=="GET" || method=="HEAD")) required="r";
        else if (account_sas && comp!="acl") {
            if (method=="GET") required=comp=="list"?"l":"r";
            if (method=="DELETE") required="d";
            if (method=="PUT") required=comp.empty()?"cw":"w";
        }
        if (permissions.find_first_of(required)==string::npos) throw http_error{403,"AuthorizationPermissionMismatch"};
        return;
    }
    // Each operation in an authenticated batch must also authenticate separately.
    if (comp=="batch" && method=="POST") return;
    char operation='w';
    if (method=="DELETE") operation=q.contains("versionid")?'x':'d';
    else if (method=="GET" || method=="HEAD") operation=comp=="list"?'l':'r';
    if (comp=="tags") operation='t';
    if (comp=="blobs") operation='f';
    if (comp=="appendblock" && permissions.find('a')!=string::npos) operation='a';
    if (method=="PUT" && comp.empty() && permissions.find('c')!=string::npos &&
        !store.rows.contains((kind=="container"?"c/":"b/")+ctx.path)) operation='c';
    if (method=="PUT" && (!ctx.req.get("x-ms-tags").empty() || ctx.req.get("x-ms-copy-source-tag-option")=="COPY") &&
        permissions.find('t')==string::npos) throw http_error{403,"AuthorizationPermissionMismatch"};
    if ((!account_sas && (comp=="acl" || (kind=="container" && comp!="list" && comp!="blobs"))) ||
        permissions.find(operation)==string::npos) throw http_error{403,"AuthorizationPermissionMismatch"};
}

// Only enabled explicitly on a TLS listener. Mirrors Azurite's basic, claims-only
// emulator mode. Never use this for identity verification outside the emulator.
static nlohmann::json check_bearer(string_view token,string_view service,string_view account) {
    const auto first=token.find('.');
    const auto last=token.rfind('.');
    if (first==string_view::npos || first==last || !first || last+1>=token.size())
        throw http_error{403,"AuthenticationFailed"};
    string encoded(token.substr(first+1,last-first-1));
    std::replace(encoded.begin(),encoded.end(),'-','+');
    std::replace(encoded.begin(),encoded.end(),'_','/');
    auto padding=(4-encoded.size()%4)%4;
    encoded.append(padding,'=');
    string raw(encoded.size(),'\0');
    int n=EVP_DecodeBlock(reinterpret_cast<unsigned char*>(raw.data()),
        reinterpret_cast<const unsigned char*>(encoded.data()),encoded.size());
    if (n<=int(padding)) throw http_error{403,"AuthenticationFailed"};
    raw.resize(n-padding);
    const auto claims=nlohmann::json::parse(raw,nullptr,false);
    for (auto key: {"iat","nbf","exp"})
        if (!claims.contains(key) || !claims[key].is_number_integer()) throw http_error{403,"AuthenticationFailed"};
    for (auto key: {"iss","aud"})
        if (!claims.contains(key) || !claims[key].is_string()) throw http_error{403,"AuthenticationFailed"};
    auto now=std::time(nullptr);
    if (claims["nbf"]>now) throw http_error{403,"AuthenticationFailed","Lifetime validation failed. Token is not yet valid."};
    if (claims["exp"]<=now) throw http_error{403,"AuthenticationFailed","Lifetime validation failed. Token has expired."};
    auto issuer=claims["iss"].get<string>();
    auto audience=claims["aud"].get<string>();
    if (audience.ends_with('/')) audience.pop_back();
    bool valid_issuer=false;
    for (auto host: {"sts.windows.net","sts.microsoftonline.de","sts.chinacloudapi.cn","sts.windows-ppe.net"})
        valid_issuer|=issuer.starts_with("https://"+string(host)+"/");
    bool valid_audience=audience=="https://storage.azure.com" || audience=="e406a681-f3d4-42a8-90b6-c2b029497af1";
    for (auto suffix: {"windows.net","chinacloudapi.cn","usgovcloudapi.net","cloudapi.de"})
        valid_audience|=audience=="https://"+string(account)+"."+string(service)+".core."+suffix;
    if (!valid_issuer) throw http_error{403,"AuthenticationFailed","Invalid issuer."};
    if (!valid_audience) throw http_error{403,"AuthenticationFailed","Invalid audience."};
    return claims;
}

static string issue_delegation(const context& ctx,const string& body) {
    const auto claims=check_bearer(ctx.req.get("authorization").substr(7),"blob",ctx.account);
    for (auto name: {"oid","tid"})
        if (!claims.contains(name) || !claims[name].is_string() || claims[name].get_ref<const string&>().empty())
            throw http_error{403,"AuthenticationFailed"};
    if (body.find("<!DOCTYPE")!=string::npos) throw http_error{400,"InvalidXmlDocument"};
    std::unique_ptr<xmlDoc,decltype(&xmlFreeDoc)> doc(
        xmlReadMemory(body.data(),body.size(),nullptr,"UTF-8",XML_PARSE_NONET|XML_PARSE_NOERROR|XML_PARSE_NOWARNING),xmlFreeDoc);
    auto root=doc?xmlDocGetRootElement(doc.get()):nullptr;
    if (!root || doc->intSubset || doc->extSubset || !xmlStrEqual(root->name,BAD_CAST "KeyInfo"))
        throw http_error{400,"InvalidXmlDocument"};
    properties times;
    for (auto node=root->children;node;node=node->next) {
        if (node->type!=XML_ELEMENT_NODE) continue;
        string name(reinterpret_cast<const char*>(node->name));
        std::unique_ptr<xmlChar,xmlFreeFunc> value(xmlNodeGetContent(node),xmlFree);
        if (!value || (name!="Start" && name!="Expiry") || times.contains(name)) throw http_error{400,"InvalidXmlDocument"};
        times[name]=reinterpret_cast<const char*>(value.get());
    }
    auto start=times["Start"],expiry=times["Expiry"];
    time_t a,b;
    try { a=sas_date(start); b=sas_date(expiry); }
    catch (const http_error&) { throw http_error{400,"InvalidXmlDocument"}; }
    const auto now=std::time(nullptr);
    if (a>=b || b-a>7*86400 || a<now-7*86400 || b>now+7*86400) throw http_error{400,"InvalidInput"};
    const auto oid=claims["oid"].get<string>(),tid=claims["tid"].get<string>();
    const string version="2026-10-06";
    auto value=delegation_key(oid+"\n"+tid+"\n"+start+"\n"+expiry+"\nb\n"+version);
    return "<UserDelegationKey><SignedOid>"+xml(oid)+"</SignedOid><SignedTid>"+xml(tid)+
        "</SignedTid><SignedStart>"+xml(start)+"</SignedStart><SignedExpiry>"+xml(expiry)+
        "</SignedExpiry><SignedService>b</SignedService><SignedVersion>"+version+
        "</SignedVersion><Value>"+value+"</Value></UserDelegationKey>";
}

void context::authenticate(string_view service,const storage& store) const {
    if (account!=store.owner) throw http_error{403,"AuthorizationFailure"};
    if (duplicate_signature) throw http_error{403,"AuthenticationFailed"};
    auto actual=req.get("authorization");
    if (actual.empty() && query.contains("sig")) return check_sas(*this,service,store);
    if (actual.empty() && service=="blob" && (req.method=="GET" || req.method=="HEAD")) {
        auto slash=path.find('/');
        auto container=store.rows.find("c/"+path.substr(0,slash));
        if (container!=store.rows.end()) {
            auto level=get(container->second.fields,"x-ms-blob-public-access");
            auto comp=get(query,"comp");
            if (level=="container" && comp=="list" && get(query,"restype")=="container") return;
            if ((level=="container" || (level=="blob" && slash!=string::npos)) &&
                (comp.empty() || comp=="metadata" || comp=="blocklist" || comp=="pagelist")) return;
        }
    }
    if (req.encrypted && req.oauth && actual.starts_with("Bearer ")) {
        if (get(query,"comp")=="acl") throw http_error{403,service=="table"?"AuthorizationFailure":"AuthenticationFailed"};
        check_bearer(actual.substr(7),service,account);
        return;
    }
    auto date = req.get("x-ms-date");
    const string timestamp(date.empty() ? req.get("date") : date);
    std::tm tm{};
    auto end = strptime(timestamp.c_str(), "%a, %d %b %Y %H:%M:%S GMT", &tm);
    if (!(service=="table" && timestamp.empty()) && (!end || *end || std::abs(std::difftime(std::time(nullptr), timegm(&tm))) > 900))
        throw http_error{403, "AuthenticationFailed"};

    string text = req.method + "\n";
    if (service=="table") {
        bool lite=actual.starts_with("SharedKeyLite ");
        if (lite) text.clear();
        else text+=string(req.get("content-md5"))+"\n"+string(req.get("content-type"))+"\n";
        text+=timestamp+"\n/"+string(account);
        auto match=[&](const string& path) {
            auto input=text+path;
            if (query.contains("comp")) input+="?comp="+query.at("comp");
            const string prefix=(lite?"SharedKeyLite ":"SharedKey ")+account+":";
            return actual.starts_with(prefix) && signed_by(account,input,actual.substr(prefix.size()));
        };
        if (match(raw_path) || (raw_path.ends_with('/') && match(raw_path.substr(0,raw_path.size()-1)))) return;
        if (secondary && raw_path.starts_with("/"+string(account)) &&
            match(string(raw_path).insert(account.size()+1,"-secondary"))) return;
        throw http_error{403,"AuthorizationFailure"};
    }
    for (string_view name : {"content-encoding","content-language","content-length","content-md5",
        "content-type","date","if-modified-since","if-match","if-none-match","if-unmodified-since","range"}) {
        auto field = req.get(name);
        if (!(name == "content-length" && field == "0") && !(name == "date" && !date.empty())) text += field;
        text += '\n';
    }
    properties canonical;
    for (auto& [name,value] : req.fields) {
        auto key = lower(name);
        if (key.starts_with("x-ms-")) {
            if (canonical.contains(key)) canonical[key] += ", ";
            canonical[key] += value;
        }
    }
    for (auto& [name,value] : canonical) text += name + ":" + value + "\n";
    text += "/" + string(account) + raw_path;
    for (auto& [name,value] : query) text += "\n" + name + ":" + value;
    const string prefix="SharedKey "+account+":";
    if (!actual.starts_with(prefix)) throw http_error{403,"AuthorizationFailure"};
    auto provided=actual.substr(prefix.size());
    if (secondary && !lower(req.get("host")).starts_with(string(account)+"-secondary.")) {
        auto original=text;
        auto pos=original.rfind("\n/"+string(account)+raw_path);
        if (pos!=string::npos) {
            original.insert(pos+3+2*account.size(),"-secondary");
            if (signed_by(account,original,provided)) return;
        }
    }
    if (!signed_by(account,text,provided)) throw http_error{403,"AuthorizationFailure"};
}

handler azure_service(storage& store,std::function<promise<void>(const context&, body_reader&, response_writer&)> operation,string service) {
    return [&store,service=std::move(service),operation = std::move(operation)](const http_request& req, body_reader& in,
                                              response_writer& out) -> promise<void> {
        std::optional<context> parsed;
        http_error failure{};
        std::optional<error_response> internal;
        try {
            auto& ctx=parsed.emplace(req,service);
            if (service=="blob" && !req.loose) {
                for (const auto& field:req.fields) {
                    if (field.first.size()<19) continue;
                    auto name=lower(field.first);
                    if (name=="x-ms-range-get-content-crc64" || name=="x-ms-encryption-key" ||
                        name=="x-ms-encryption-key-sha256" || name=="x-ms-encryption-algorithm")
                        throw http_error{500,"FeatureNotSupported"};
                }
            }
            auto version=req.get("x-ms-version");
            if (!store.skip_api_version_check && !version.empty() && (version.size()!=10 || version[4]!='-' || version[7]!='-' ||
                version.find_first_not_of("0123456789-")!=string_view::npos)) throw http_error{400,"InvalidHeaderValue"};
            if (service=="blob" && get(ctx.query,"comp")=="userdelegationkey" && !req.get("authorization").starts_with("Bearer "))
                throw http_error{403,"AuthenticationFailed","Only authentication scheme Bearer is supported"};
            if (req.method!="OPTIONS") ctx.authenticate(service,store);
            if (service=="blob" && req.method=="POST" && ctx.path.empty() && get(ctx.query,"comp")=="userdelegationkey") {
                auto body=co_await read_text(in,8192);
                co_await out.reply(200,issue_delegation(ctx,body),ctx.common+"Content-Type: application/xml\r\n");
                co_return;
            }
            if (co_await handle_control(store,ctx,in,out)) co_return;
            co_await operation(ctx, in, out);
            co_return;
        } catch (const http_error& error) {
            failure = error;
        } catch (const std::exception& error) {
            if (service!="queue" || !parsed) throw;
            internal.emplace(queue_failure(req.method,parsed->id,error));
        }
        if (internal) {
            co_await out.reply(internal->status,internal->body,internal->headers);
            co_return;
        }
        if (!parsed) {
            auto body="<Error><Code>"+failure.code+"</Code><Message>"+failure.code+"</Message></Error>";
            co_await out.reply(failure.status,req.method=="HEAD"?string{}:body,
                "Content-Type: application/xml\r\nx-ms-error-code: "+failure.code+"\r\nx-ms-request-id: "+identifier()+"\r\n");
            co_return;
        }
        const auto& ctx=*parsed;
        if (service=="table") {
            co_await out.reply(failure.status,table_error(failure,ctx.id),ctx.common+"Content-Type: application/json;odata=minimalmetadata;charset=utf-8\r\nx-ms-error-code: "+failure.code+"\r\n");
            co_return;
        }
        // Drain an upload that is already in flight. Closing a socket with
        // unread bytes can turn the quota response into a TCP reset.
        if (failure.code=="MemoryExtentStoreAtSizeLimit" && req.get("expect").empty())
            while (!(co_await in.next()).empty()) {}
        auto message=failure.code;
        if (failure.code=="CannotVerifyCopySource" && failure.status==403)
            message="This request is not authorized to perform this operation using this permission.";
        if (failure.code=="AuthenticationFailed") message="Server failed to authenticate the request.";
        if (failure.code=="OutOfRangeQueryParameterValue") message="One of the query parameters specified in the request URI is outside the permissible range.";
        if (failure.code=="RequestBodyTooLarge") message="The request body is too large and exceeds the maximum permissible limit.";
        if (failure.code=="InvalidCorsRequest") message="A required CORS header is not present.";
        if (failure.code=="CorsPreflightFailure") message="CORS not enabled or no matching rule found for this request.";
        if (auto text=condition_message(failure.code);!text.empty()) message=text;
        if (failure.code=="BlobIsSealed") message="The specified blob is sealed, and its contents can't be modified unless the blob is re-created after a delete.";
        if (failure.code=="InvalidResourceName") message="The specified resource name contains invalid characters.";
        if (failure.code=="OutOfRangeInput") message="The specified resource name length is not within the permissible limits.";
        string details;
        if (!failure.detail.empty()) {
            if (failure.code=="AuthenticationFailed") details="<AuthenticationErrorDetail>"+xml(failure.detail)+"</AuthenticationErrorDetail>";
            else message=failure.detail;
        }
        if (failure.code=="InvalidHeaderValue") {
            message="The value for one of the HTTP headers is not in the correct format.";
            if (auto value=req.get("x-ms-proposed-lease-id"); !value.empty())
                details="<HeaderName>x-ms-proposed-lease-id</HeaderName><HeaderValue>"+xml(value)+"</HeaderValue>";
            if (failure.detail=="x-ms-content-crc64" || failure.detail=="x-ms-source-content-crc64")
                details="<HeaderName>"+failure.detail+"</HeaderName><HeaderValue>"+xml(req.get(failure.detail))+"</HeaderValue>";
        }
        const string body = "<?xml version=\"1.0\" encoding=\"utf-8\"?><Error><Code>" + failure.code +
            "</Code><Message>" + xml(message) + "\nRequestId:" + ctx.id + "\nTime:" + iso_date() + "</Message>"+details+"</Error>";
        if (req.method=="HEAD") co_await out.reply(failure.status,{},ctx.common+"x-ms-error-code: "+failure.code+"\r\n");
        else co_await out.reply(failure.status, body, ctx.common + "Content-Type: application/xml\r\nx-ms-error-code: " + failure.code + "\r\n");
    };
}
} // namespace fasrite
