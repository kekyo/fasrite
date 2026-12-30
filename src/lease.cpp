/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include "lease.h"
#include "azure.h"
#include <algorithm>
#include <charconv>

namespace fasrite {
static int64_t now_ms() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
}
static int64_t seconds(string_view input) {
    int64_t value{};
    auto end=input.data()+input.size();
    auto result=std::from_chars(input.data(),end,value);
    if (result.ptr!=end || result.ec!=std::errc{}) throw http_error{400,"InvalidHeaderValue"};
    return value;
}

static bool valid_id(string_view id) {
    if (id.size()==38 && ((id.front()=='{' && id.back()=='}') || (id.front()=='(' && id.back()==')')))
        id=id.substr(1,36);
    if (id.starts_with("{0x") || id.starts_with("{0X")) {
        int depth=0;
        size_t digits=0;
        for (size_t i=0;i<id.size();++i) {
            char c=id[i];
            if (c=='{') ++depth;
            else if (c=='}') { if (--depth<0) return false; }
            else if (c=='0' && i+1<id.size() && (id[i+1]=='x'||id[i+1]=='X')) ++i;
            else if (std::isxdigit(static_cast<unsigned char>(c))) ++digits;
            else if (c!=',' && c!=' ') return false;
        }
        return depth==0 && digits==32;
    }
    if (id.size()!=36 && id.size()!=32) return false;
    for (size_t i=0;i<id.size();++i) {
        if (id.size()==36 && (i==8 || i==13 || i==18 || i==23)) {
            if (id[i]!='-') return false;
        } else if (!std::isxdigit(static_cast<unsigned char>(id[i]))) return false;
    }
    return true;
}

void refresh_lease(record& row) {
    auto& p=row.fields;
    if (p.contains("@until") && seconds(p.at("@until"))<=now_ms()) {
        p["x-ms-lease-state"]=p["x-ms-lease-state"]=="breaking"?"broken":"expired";
        p["x-ms-lease-status"]="unlocked";
        p.erase("x-ms-lease-duration");
        p.erase("@until");
    }
}

void check_lease(const http_request& req, const record& row, bool directory, bool writing) {
    auto id=req.get("x-ms-lease-id");
    bool locked=get(row.fields,"x-ms-lease-status")=="locked";
    if (locked && writing && id.empty()) throw http_error{412,"LeaseIdMissing"};
    if (id.empty()) return;
    if (!locked) throw http_error{412,directory?"LeaseNotPresentWithContainerOperation":"LeaseNotPresentWithBlobOperation"};
    if (id!=get(row.fields,"@lease"))
        throw http_error{412,directory?"LeaseIdMismatchWithContainerOperation":"LeaseIdMismatchWithBlobOperation"};
}

string change_lease(const http_request& req,record& row,int& status) {
    auto& p=row.fields;
    auto& state=p["x-ms-lease-state"];
    const auto action=req.get("x-ms-lease-action");
    const auto proposed=req.get("x-ms-proposed-lease-id");
    const auto id=req.get("x-ms-lease-id");
    if (!proposed.empty() && !valid_id(proposed)) throw http_error{400,"InvalidHeaderValue"};
    const auto now=now_ms();
    status=200;
    if (action=="acquire") {
        if (state=="breaking") throw http_error{409,"LeaseIsBreakingAndCannotBeAcquired"};
        if (state=="leased" && proposed!=p["@lease"]) throw http_error{409,"LeaseAlreadyPresent"};
        auto duration=seconds(req.get("x-ms-lease-duration"));
        if (duration!=-1 && (duration<15 || duration>60)) throw http_error{400,"InvalidHeaderValue"};
        p["@lease"]=proposed.empty()?identifier():string(proposed);
        p["@duration"]=std::to_string(duration);
        status=201;
    } else if (action=="break") {
        if (state=="available") throw http_error{409,"LeaseNotPresentWithLeaseOperation"};
        int64_t left=p.contains("@until")?std::max<int64_t>(0,seconds(p["@until"])-now):0;
        auto period=req.get("x-ms-lease-break-period");
        if (!period.empty()) {
            auto specified=seconds(period);
            if (specified<0 || specified>60) throw http_error{400,"InvalidHeaderValue"};
            if (!p.contains("@until") && state=="leased") left=specified*1000;
            else left=std::min(left,specified*1000);
        }
        p["@until"]=std::to_string(now+left);
        p.erase("x-ms-lease-duration");
        state="breaking";
        refresh_lease(row);
        status=202;
        return "x-ms-lease-time: "+std::to_string((left+500)/1000)+"\r\n";
    } else {
        if (state=="available") throw http_error{409,action=="renew"?"LeaseIdMismatchWithLeaseOperation":"LeaseNotPresentWithLeaseOperation"};
        if (id!=get(p,"@lease")) throw http_error{409,"LeaseIdMismatchWithLeaseOperation"};
        if (action=="release") {
            state="available";
            p["x-ms-lease-status"]="unlocked";
            for (auto key: {"@lease","@duration","@until","x-ms-lease-duration"}) p.erase(key);
            return {};
        }
        if (action=="change") {
            if (state=="breaking") throw http_error{409,"LeaseIsBreakingAndCannotBeChanged"};
            if (state!="leased") throw http_error{409,"LeaseNotPresentWithLeaseOperation"};
            if (proposed.empty()) throw http_error{400,"MissingRequiredHeader"};
            p["@lease"]=proposed;
            return "x-ms-lease-id: "+string(proposed)+"\r\n";
        }
        if (action!="renew") throw http_error{400,"InvalidHeaderValue"};
        if (state=="broken" || state=="breaking") throw http_error{409,"LeaseIsBrokenAndCannotBeRenewed"};
    }
    auto duration=seconds(p.at("@duration"));
    if (duration>0) p["@until"]=std::to_string(now+duration*1000);
    else p.erase("@until");
    p["x-ms-lease-duration"]=duration<0?"infinite":"fixed";
    state="leased";
    p["x-ms-lease-status"]="locked";
    return "x-ms-lease-id: "+p.at("@lease")+"\r\n";
}
} // namespace fasrite
