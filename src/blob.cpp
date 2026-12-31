/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include <libxml/parser.h>
#include "blob.h"
#include "conditions.h"
#include "metrics.h"
#include "lease.h"
#include "tags.h"
#include "multipart.h"
#include <algorithm>
#include <charconv>
#include <openssl/evp.h>

namespace fasrite {


static void stamp(record& row) {
    row.fields["ETag"] = "\"" + identifier() + "\"";
    row.fields["Last-Modified"] = http_date();
}



// Only transactional hashes allow omitted Base64 padding. Account keys,
// signatures and other fields continue to use the strict decoder.
static string digest_header(string_view value,const http_error& malformed,bool crc=false) {
    if (value.ends_with("===")) throw malformed;
    while (value.ends_with('=')) value.remove_suffix(1);
    string padded(value);
    padded.append((4-value.size()%4)%4,'=');
    size_t size;
    try {
        size=unbase64(padded).size();
    } catch (const http_error&) {
        throw malformed;
    }
    // A longer CRC is well formed but will not match the eight computed bytes.
    if (crc ? size<8 : size!=16) throw malformed;
    return padded;
}

struct expected_checksums {
    string md5,crc;
    expected_checksums(const http_request& req,bool copy,string_view comp) {
        const bool blob=comp.empty() && req.get("x-ms-blob-type")=="BlockBlob";
        const bool source_only=copy && !blob;
        const auto source=copy?req.get("x-ms-source-content-md5"):string_view{};
        const auto property=blob?req.get("x-ms-blob-content-md5"):string_view{};
        const auto content=source_only?string_view{}:req.get("content-md5");
        const auto crc_name=source_only?"x-ms-source-content-crc64":"x-ms-content-crc64";
        const auto value=req.get(crc_name);
        if ((!source.empty() || !property.empty() || !content.empty()) && !value.empty())
            throw http_error{400,"BothCrc64AndMd5HeaderPresent"};
        // Put Blob From URL validates all three headers before opening the
        // source, but only compares the first one present in this order.
        for (auto candidate:{source,property,content}) {
            if (candidate.empty()) continue;
            auto normalized=digest_header(candidate,{400,"InvalidMd5"});
            if (md5.empty()) md5=std::move(normalized);
            if (!copy) break;
        }
        if (!value.empty()) crc=digest_header(value,{400,"InvalidHeaderValue",crc_name},true);
    }
};

class checksums {
    std::unique_ptr<EVP_MD_CTX,decltype(&EVP_MD_CTX_free)> md;
    bool compute_crc;
    uint64_t crc=0;
    string verified_md5,verified_crc;
public:
    checksums(bool need_md5,bool need_crc)
        : md(need_md5?EVP_MD_CTX_new():nullptr,EVP_MD_CTX_free), compute_crc(need_crc) {
        if (need_md5 && (!md || !EVP_DigestInit_ex2(md.get(),EVP_md5(),nullptr))) throw std::runtime_error("MD5 unavailable");
    }
    // Only digests computed from the immutable full body can replace a read.
    // Content-MD5 is a writable Blob property and may have any value.
    void reuse(const record& source) {
        if (get(source.fields,"x-ms-blob-type")!="BlockBlob") return;
        if (md && !(verified_md5=get(source.fields,"@body-md5")).empty()) md.reset();
        if (compute_crc && !(verified_crc=get(source.fields,"@body-crc")).empty()) compute_crc=false;
    }
    bool required() const { return md || compute_crc; }
    struct timing { metrics::counter hash,md5,crc; };
    void add(string_view bytes,timing* local=nullptr) {
        metrics::timer elapsed(local?local->hash:metrics::hash);
        if (md) {
            metrics::timer digest(local?local->md5:metrics::md5);
            if (!EVP_DigestUpdate(md.get(),bytes.data(),bytes.size())) throw std::runtime_error("MD5 update failed");
            digest.finish(bytes.size());
        }
        if (compute_crc) {
            metrics::timer checksum(local?local->crc:metrics::crc);
            crc=crc64(bytes,crc);
            checksum.finish(bytes.size());
        }
        elapsed.finish(bytes.size());
    }
    std::optional<promise<void>> submit(string_view bytes,digest_pool* pool) {
        // At most one chunk per upload is outstanding. The reader holds it
        // until completion, preserving the update order of both digests.
        if (pool && bytes.size()>=65536 && bytes.size()<=131072) {
            if (pool->active<pool->limit) return dispatch(bytes,*pool);
            if (metrics::enabled) ++metrics::hash_fallback;
        }
        add(bytes);
        return {};
    }
    promise<void> dispatch(string_view bytes,digest_pool& pool) {
        ++pool.active;
        if (metrics::enabled) metrics::hash_peak=std::max(metrics::hash_peak,++metrics::hash_active);
        std::exception_ptr failure;
        timing local;
        metrics::timer elapsed(metrics::hash_handoff);
        co_await cardio::switch_to(pool.workers);
        try { add(bytes,&local); }
        catch (...) { failure=std::current_exception(); }
        co_await cardio::switch_to(pool.primary);
        --pool.active;
        if (metrics::enabled) {
            --metrics::hash_active;
            elapsed.finish(bytes.size(),local.hash.ns);
            metrics::hash.merge(local.hash);
            metrics::md5.merge(local.md5);
            metrics::crc.merge(local.crc);
        }
        if (failure) std::rethrow_exception(failure);
        co_return;
    }
    std::pair<string,string> finish(const expected_checksums& expected) {
        auto hash=std::move(verified_md5);
        auto encoded_crc=std::move(verified_crc);
        if (md) {
            unsigned char digest[EVP_MAX_MD_SIZE];
            unsigned int size=0;
            if (!EVP_DigestFinal_ex(md.get(),digest,&size)) throw std::runtime_error("MD5 finalization failed");
            hash=base64({reinterpret_cast<char*>(digest),size});
        }
        if (compute_crc) {
            string little;
            for (int i=0;i<8;++i) little+=static_cast<char>(crc>>(8*i));
            encoded_crc=base64(little);
        }
        if (!expected.md5.empty() && expected.md5!=hash) throw http_error{400,"Md5Mismatch"};
        if (!expected.crc.empty() && expected.crc!=encoded_crc) throw http_error{400,"Crc64Mismatch"};
        return {std::move(hash),std::move(encoded_crc)};
    }
};

std::pair<string,string> blob_checksums(const http_request& req,const std::vector<string>& chunks) {
    expected_checksums expected(req,false,{});
    checksums hash(true,true);
    for (auto& bytes:chunks) hash.add(bytes);
    return hash.finish(expected);
}

static promise<record> local_copy(storage& destination,const context& ctx,checksums* hash);

// A digest may be needed for validation even when it must not be echoed.
// Keep transactional headers separate from the persisted Blob properties.
static promise<string> transfer(storage& store,const context& ctx,body_reader& in,
                                record& row,string_view comp,bool copy,const expected_checksums& expected) {
    const auto& req=ctx.req;
    bool supplied_md5=!expected.md5.empty();
    bool clear=comp=="page" && req.get("x-ms-page-write")=="clear";
    auto version=req.get("x-ms-version");
    bool echo_md5=!clear && (comp.empty() || (comp=="block" && copy) ||
        (supplied_md5 && (comp!="block" || version.empty() || version>="2019-02-02")));
    bool echo_crc=comp.empty() ? copy && req.get("x-ms-blob-type")=="BlockBlob" :
        comp=="block" ? !supplied_md5 : !clear;
    checksums hash(echo_md5 || supplied_md5,echo_crc || !expected.crc.empty());
    if (copy) {
        row=co_await local_copy(store,ctx,&hash);
    } else {
        metrics::timer uploading(metrics::upload);
        co_await store.upload(row,in,comp.empty() || comp=="appendblock",
            [&](string_view part) { return hash.submit(part,store.digests); },req.get("content-length"));
        uploading.finish(row.size);
    }
    auto [md5,crc]=hash.finish(expected);
    if (comp.empty()) {
        row.fields["Content-MD5"]=md5;
        if (req.get("x-ms-blob-type")=="BlockBlob") {
            row.fields["@body-md5"]=md5;
            if (!crc.empty()) row.fields["@body-crc"]=crc;
        }
    }
    string result;
    if (echo_md5) result="Content-MD5: "+md5+"\r\n";
    if (echo_crc) result+="x-ms-content-crc64: "+crc+"\r\n";
    co_return result;
}

static bool decimal(string_view input, uint64_t& n) {
    auto end = input.data() + input.size();
    auto result = std::from_chars(input.data(),end,n);
    return result.ec == std::errc{} && result.ptr == end;
}

static std::optional<std::pair<uint64_t,uint64_t>> range_of(const http_request& req) {
    auto value = req.get("x-ms-range");
    if (value.empty()) value = req.get("range");
    if (!value.starts_with("bytes=")) return {};
    value.remove_prefix(6);
    auto split = value.find('-');
    uint64_t start, end = UINT64_MAX;
    if (split == string_view::npos || !decimal(value.substr(0,split),start)) return {};
    if (value.size() > split+1 && !decimal(value.substr(split+1),end)) return {};
    if (start > end) return {};
    return std::pair(start,end);
}

extent_list slice(const record& row, uint64_t start, uint64_t size) {
    return row.chunks.range(start,size);
}

static uint64_t numeric(string_view input) {
    uint64_t n;
    if (!decimal(input,n)) throw http_error{400,"InvalidHeaderValue"};
    return n;
}

static void erase_prefix(const storage& store, changes& batch, const string& prefix) {
    for (auto it = store.rows.lower_bound(prefix); it != store.rows.end() && it->first.starts_with(prefix); ++it)
        batch[it->first] = std::nullopt;
}


// Each category is sorted by blob name, then by its NUL-separated suffix.
// A bounded merge avoids materializing every matching name for each page.
struct listing_source {
    string root,match;
    decltype(storage::rows)::const_iterator it;
    const record* staged;
    std::pair<string_view,string_view> key() const {
        auto tail=string_view(it->first).substr(root.size());
        auto cut=tail.find('\0');
        return {tail.substr(0,cut),cut==string_view::npos || staged?"~":tail.substr(cut+1)};
    }
};

static string after_prefix(string text) {
    while (!text.empty() && static_cast<unsigned char>(text.back())==255) text.pop_back();
    if (!text.empty()) ++text.back();
    return text;
}

static string list(const storage& store, const context& ctx, const string& container) {
    const auto& q = ctx.query;
    auto prefix = get(q,"prefix"), marker = get(q,"marker"), delimiter = get(q,"delimiter");
    bool containers = container.empty();
    auto base = containers ? string("c/") : "b/"+container+"/";
    auto limit = q.contains("maxresults") ? std::min<uint64_t>(5000,numeric(q.at("maxresults"))) : 5000;
    if (!limit) throw http_error{400,"OutOfRangeQueryParameterValue"};
    string result = "<EnumerationResults ServiceEndpoint=\"http://" + xml(ctx.req.get("host")) +
        "/" + ctx.account + "\" ContainerName=\"" + xml(container) + "\"><Prefix>" + xml(prefix) +
        "</Prefix><Marker>" + xml(marker) + "</Marker><MaxResults>" + std::to_string(limit) +
        "</MaxResults><Delimiter>" + xml(delimiter) + "</Delimiter>";
    result += containers ? "<Containers>" : "<Blobs>";
    string next, last;
    auto include=lower(get(q,"include"));
    bool compound=!containers && (include.find("snapshots")!=string::npos || include.find("versions")!=string::npos);
    auto start=std::max(prefix,get(q,"startfrom"));
    const bool encoded=compound && marker.starts_with("f:");
    if (encoded) {
        try {
            auto position=unbase64(marker.substr(2));
            start=std::max(start,position.substr(0,position.rfind('\x01')));
        } catch (const http_error&) {
            // Preserve the existing no-match behavior for opaque markers.
        }
    } else if (!marker.empty()) start=std::max(start,marker);
    record staged;
    staged.fields["x-ms-blob-type"]="BlockBlob";
    staged.fields["Content-Type"]="application/octet-stream";
    std::vector<listing_source> sources;
    auto add=[&](const string& root,const record* pending=nullptr) {
        auto key=root+start;
        auto it=!encoded && !marker.empty() && start==marker?
            store.rows.upper_bound(key):store.rows.lower_bound(key);
        sources.push_back({root,root+prefix,it,pending});
    };
    if (!containers && include.find("uncommittedblobs")!=string::npos) add("u/"+container+"/",&staged);
    add(base);
    if (!containers && include.find("snapshots")!=string::npos) add("s/"+container+"/");
    if (!containers && (","+include+",").find(",versions,")!=string::npos) add("v/"+container+"/");
    for (;;) {
        listing_source* chosen=nullptr;
        for (auto& source:sources) {
            if (source.it==store.rows.end() || !source.it->first.starts_with(source.match)) continue;
            if (!chosen || source.key()<=chosen->key()) chosen=&source;
        }
        if (!chosen) break;
        if (metrics::enabled) ++metrics::blob_scan.calls;
        auto tuple=chosen->key();
        string name(tuple.first);
        const auto* item=chosen->staged?chosen->staged:&chosen->it->second;
        auto pos = delimiter.empty() ? string::npos : name.find(delimiter,prefix.size());
        if (pos!=string::npos) {
            name.resize(pos+delimiter.size());
            const auto after=after_prefix(name);
            for (auto& source:sources) source.it=after.empty()?store.rows.end():store.rows.lower_bound(source.root+after);
        } else {
            for (auto& source:sources) {
                if (source.it==store.rows.end() || !source.it->first.starts_with(source.match) || source.key()!=tuple) continue;
                if (source.staged) source.it=store.rows.lower_bound(source.root+name+'\x01');
                else ++source.it;
            }
        }
        auto cursor=compound?name+"\x01"+string(tuple.second):string{};
        if (compound && marker.starts_with("f:")) {
            if ("f:"+base64(cursor)==marker) marker.clear();
            continue;
        }
        if (!marker.empty() && name<=marker) continue;
        if (!limit) { next = last; break; }
        --limit;
        last = compound ? "f:"+base64(cursor) : name;
        if (pos != string::npos) {
            result += "<BlobPrefix><Name>"+xml(name)+"</Name></BlobPrefix>";
            continue;
        }
        const auto& row = *item;
        const auto& props = row.fields;
        result += containers ? "<Container>" : "<Blob>";
        result += "<Name>" + xml(name) + "</Name>";
        if (props.contains("@snapshot")) result+="<Snapshot>"+props.at("@snapshot")+"</Snapshot>";
        if (props.contains("x-ms-version-id")) {
            result+="<VersionId>"+props.at("x-ms-version-id")+"</VersionId>";
            if (tuple.second=="~") result+="<IsCurrentVersion>true</IsCurrentVersion>";
        }
        string etag=get(props,"ETag");
        if (etag.size()>1 && etag.front()=='"') etag=etag.substr(1,etag.size()-2);
        result+="<Properties><Last-Modified>" +
            get(props,"Last-Modified") + "</Last-Modified><Etag>" + xml(etag) +
            "</Etag><LeaseStatus>" + get(props,"x-ms-lease-status") + "</LeaseStatus><LeaseState>" +
            get(props,"x-ms-lease-state") + "</LeaseState>";
        if (!containers) {
            result += "<BlobType>"+get(props,"x-ms-blob-type")+"</BlobType><Content-Length>"+
                std::to_string(row.size)+"</Content-Length><Content-Type>"+xml(get(props,"Content-Type"))+
                "</Content-Type><Content-MD5>"+get(props,"Content-MD5")+"</Content-MD5>";
            if (props.contains("x-ms-blob-sealed"))
                result+="<Sealed>"+props.at("x-ms-blob-sealed")+"</Sealed>";
            if (props.contains("x-ms-access-tier"))
                result+="<AccessTier>"+xml(props.at("x-ms-access-tier"))+"</AccessTier>";
            if (get(props,"x-ms-access-tier-inferred")=="true") result+="<AccessTierInferred>true</AccessTierInferred>";
            if (props.contains("x-ms-tag-count")) result+="<TagCount>"+props.at("x-ms-tag-count")+"</TagCount>";
        }
        result += "</Properties>";
        if (get(q,"include").find("metadata") != string::npos) result += metadata_xml(row);
        if (include.find("tags")!=string::npos) result+=tags_xml(row);
        result += containers ? "</Container>" : "</Blob>";
    }
    result += containers ? "</Containers>" : "</Blobs>";
    return result+"<NextMarker>"+xml(next)+"</NextMarker></EnumerationResults>";
}

static string block_prefix(const context& ctx) {
    return "u/"+ctx.path+'\0';
}

static string block_list(const storage& store,const context& ctx,const record* row) {
    string result = "<BlockList>";
    const auto kind = get(ctx.query,"blocklisttype");
    auto prefix = block_prefix(ctx);
    if (!row) {
        auto first = store.rows.lower_bound(prefix);
        if (first == store.rows.end() || !first->first.starts_with(prefix)) throw http_error{404,"BlobNotFound"};
    }
    if (kind != "uncommitted") {
        result += "<CommittedBlocks>";
        if (row) {
            for (int i = 0; ; ++i) {
                auto suffix = std::to_string(i);
                auto id = get(row->fields,"@id"+suffix);
                if (id.empty()) break;
                result += "<Block><Name>"+xml(id)+"</Name><Size>"+row->fields.at("@length"+suffix)+"</Size></Block>";
            }
        }
        result += "</CommittedBlocks>";
    }
    if (kind == "all" || kind == "uncommitted") {
        result += "<UncommittedBlocks>";
        for (auto it=store.rows.lower_bound(prefix); it!=store.rows.end() && it->first.starts_with(prefix); ++it)
            result += "<Block><Name>"+xml(it->first.substr(prefix.size()))+"</Name><Size>"+
                std::to_string(it->second.size)+"</Size></Block>";
        result += "</UncommittedBlocks>";
    }
    return result+"</BlockList>";
}

static void assemble(const storage& store, const context& ctx, const record* previous, const string& text, record& row) {
    // The request consists of a flat list of block IDs. No DTDs or external entities.
    if (text.find("<!DOCTYPE") != string::npos) throw http_error{400,"InvalidXmlDocument"};
    std::unique_ptr<xmlDoc,decltype(&xmlFreeDoc)> doc(
        xmlReadMemory(text.data(),text.size(),nullptr,"UTF-8",XML_PARSE_NONET|XML_PARSE_NOERROR|XML_PARSE_NOWARNING),
        xmlFreeDoc);
    auto root = doc ? xmlDocGetRootElement(doc.get()) : nullptr;
    if (!root || doc->intSubset || doc->extSubset || !xmlStrEqual(root->name,BAD_CAST "BlockList"))
        throw http_error{400,"InvalidXmlDocument"};
    std::map<string,std::pair<uint64_t,uint64_t>> committed;
    uint64_t offset = 0;
    if (previous) {
        for (size_t i = 0; ; ++i) {
            auto suffix = std::to_string(i);
            auto id = get(previous->fields,"@id"+suffix);
            if (id.empty()) break;
            auto length = numeric(previous->fields.at("@length"+suffix));
            committed[id] = {offset,length};
            offset += length;
        }
    }
    unsigned count = 0;
    for (auto node = root->children; node; node = node->next) {
        if (node->type != XML_ELEMENT_NODE) continue;
        string kind(reinterpret_cast<const char*>(node->name));
        if (kind != "Latest" && kind != "Committed" && kind != "Uncommitted") throw http_error{400,"InvalidXmlDocument"};
        std::unique_ptr<xmlChar,xmlFreeFunc> content(xmlNodeGetContent(node),xmlFree);
        if (!content) throw http_error{400,"InvalidXmlDocument"};
        string id(reinterpret_cast<const char*>(content.get()));
        auto it = store.rows.find(block_prefix(ctx)+id);
        uint64_t size;
        if (kind != "Committed" && it != store.rows.end()) {
            auto& block = it->second;
            row.chunks.append(block.chunks);
            size = block.size;
        } else if (kind != "Uncommitted" && previous && committed.contains(id)) {
            auto [start,n] = committed.at(id);
            auto parts = slice(*previous,start,n);
            row.chunks.append(parts);
            size = n;
        } else throw http_error{400,"InvalidBlockList"};
        row.size += size;
        if (count >= 50000) throw http_error{400,"BlockListTooLong"};
        auto suffix = std::to_string(count++);
        row.fields["@id"+suffix] = id;
        row.fields["@length"+suffix] = std::to_string(size);
    }
}

static void content_properties(const http_request& req, record& row,bool preserve=false) {
    if (req.get("x-ms-blob-type").empty() && !preserve) row.fields.erase("Content-Type");
    else if (!preserve || !row.fields.contains("Content-Type")) row.fields["Content-Type"] = "application/octet-stream";
    if (auto value=req.get("x-ms-blob-content-md5");!value.empty()) row.fields["Content-MD5"]=value;
    else if (!preserve && req.get("x-ms-blob-type").empty()) row.fields.erase("Content-MD5");
    for (string name : {"content-type","cache-control","content-disposition","content-language","content-encoding"}) {
        auto value = req.get("x-ms-blob-"+name);
        if (!preserve && value.empty() && name=="content-type" && req.get("x-ms-blob-type")=="BlockBlob")
            value = req.get("content-type");
        if (name=="content-type") name="Content-Type";
        if (!value.empty()) row.fields[name]=value;
        else if (!preserve && name!="Content-Type") row.fields.erase(name);
    }
}

// Protocol ranges track individual writes. Adjacent uploads must stay
// distinguishable even if the allocator happened to place them together.
string page_key(uint64_t start) {
    auto text=std::to_string(start);
    return "@page/"+string(20-text.size(),'0')+text;
}

void validate_append_length(uint64_t length,bool create,bool loose) {
    if (create) {
        if (length && !loose) throw http_error{400,"InvalidOperation"};
    } else {
        if (!length) throw http_error{400,"InvalidHeaderValue"};
        if (length>100U*1024*1024) throw http_error{413,"RequestBodyTooLarge"};
    }
}

std::pair<properties::const_iterator,properties::const_iterator>
affected_pages(const properties& ranges,uint64_t start,uint64_t limit) {
    auto first=ranges.lower_bound(page_key(start));
    if (first!=ranges.begin() && std::prev(first)->first.starts_with("@page/") &&
        numeric(std::prev(first)->second)>start) --first;
    return {first,ranges.lower_bound(page_key(limit))};
}

static void replace_pages(record& row,uint64_t start,uint64_t limit,bool clear) {
    auto save=[&](uint64_t a,uint64_t b){row.fields[page_key(a)]=std::to_string(b);};
    auto [first,end]=affected_pages(row.fields,start,limit);
    while (first!=end) {
        auto a=numeric(first->first.substr(6)),b=numeric(first->second);
        first=row.fields.erase(first);
        if (a<start) save(a,start);
        if (b>limit) save(limit,b);
    }
    if (!clear) save(start,limit);
}

static void update_pages(record& row, const http_request& req, const record& payload) {
    auto range = range_of(req);
    if (!range) throw http_error{400,"InvalidHeaderValue"};
    auto [start,end] = *range;
    if (end >= row.size || start % 512 || end % 512 != 511) throw http_error{416,"InvalidPageRange"};
    auto size = end+1-start;
    bool clear = req.get("x-ms-page-write") == "clear";
    if (payload.size != (clear ? 0 : size)) throw http_error{400,"InvalidPageRange"};
    auto result = slice(row,0,start);
    if (clear) result.push_back({nullptr,extent::hole,size});
    else result.append(payload.chunks);
    auto after = slice(row,end+1,row.size-end-1);
    result.append(after);
    row.chunks = std::move(result);
    replace_pages(row,start,end+1,clear);
}

static string page_ranges(const record& row,const http_request& req) {
    string result="<PageList>";
    auto selection=range_of(req);
    uint64_t start=0,limit=row.size;
    if (selection) {
        start=selection->first;
        if (start>=row.size) throw http_error{416,"InvalidRange"};
        if (selection->second<limit) limit=selection->second+1;
    }
    auto [first,end]=affected_pages(row.fields,start,limit);
    for (;first!=end;++first) {
        auto a=numeric(first->first.substr(6)),b=numeric(first->second);
        result+="<PageRange><Start>"+std::to_string(std::max(a,start))+
            "</Start><End>"+std::to_string(std::min(b,limit)-1)+"</End></PageRange>";
    }
    return result+"</PageList>";
}

static time_t parse_date(string_view value) {
    std::tm tm{};
    if (!strptime(string(value).c_str(),"%a, %d %b %Y %H:%M:%S GMT",&tm)) throw http_error{400,"InvalidHeaderValue"};
    return timegm(&tm);
}

static void conditions(const http_request& req, const record* current, bool read) {
    conditions_spec spec;
    spec.exclude=condition_tags(req.get("if-none-match"));
    if (read && !current) {
        // A missing target precedes If-Match in HTTP reads.
        validate_conditions(spec,{},true);
        throw http_error{404,"BlobNotFound"};
    }
    spec.match=condition_tags(req.get("if-match"));
    if (auto field=req.get("if-modified-since");!field.empty()) spec.modified=parse_date(field);
    if (auto field=req.get("if-unmodified-since");!field.empty()) spec.unmodified=parse_date(field);
    if (!spec.modified && !spec.unmodified && spec.match.empty() && spec.exclude.empty()) return;
    auto resource=resource_state(current!=nullptr,current?get(current->fields,"ETag"):string{},
        current && (spec.modified || spec.unmodified)?parse_date(current->fields.at("Last-Modified")):0);
    validate_conditions(spec,resource,read);
}

static void initialize(record& row) {
    stamp(row);
    row.fields["x-ms-creation-time"]=row.fields["Last-Modified"];
    row.fields["x-ms-lease-status"]="unlocked";
    row.fields["x-ms-lease-state"]="available";
    row.fields["x-ms-server-encrypted"]="true";
}

static string update_headers(const record& row) {
    return "ETag: "+row.fields.at("ETag")+"\r\nLast-Modified: "+row.fields.at("Last-Modified")+
        "\r\nx-ms-request-server-encrypted: true\r\n";
}


static promise<void> download(storage& store, const context& ctx, const record& source, response_writer& out) {
    // Pin before the first suspension. Private block IDs and page ranges
    // are not HTTP fields, and can dwarf the requested range.
    record row;
    row.size=source.size;
    row.chunks=source.chunks;
    row.fields.insert(source.fields.begin(),source.fields.lower_bound("@"));
    row.fields.insert(source.fields.lower_bound("A"),source.fields.end());
    if (ctx.query.contains("sig") && ctx.req.get("authorization").empty()) {
        for (auto [query,header]:std::initializer_list<std::pair<string_view,string_view>>{
            {"rscc","cache-control"},{"rscd","content-disposition"},{"rsce","content-encoding"},
            {"rscl","content-language"},{"rsct","Content-Type"}}) {
            auto value=get(ctx.query,query);
            if (!value.empty()) row.fields[string(header)]=value;
        }
    }
    auto range = range_of(ctx.req);
    int status = 200;
    if (row.fields.contains("Content-MD5")) row.fields["x-ms-blob-content-md5"]=row.fields.at("Content-MD5");
    if (ctx.req.method == "GET" && range) {
        auto [start,end] = *range;
        bool page=get(row.fields,"x-ms-blob-type")=="PageBlob";
        if (start > row.size || (!page && row.size && start==row.size) || (!row.size && end && end!=UINT64_MAX)) {
            auto message="<Error><Code>InvalidRange</Code><Message>The range specified is invalid.</Message></Error>";
            co_await out.reply(416,message,ctx.common+"Content-Type: application/xml\r\nx-ms-error-code: InvalidRange\r\nContent-Range: bytes */"+
                std::to_string(row.size)+"\r\n");
            co_return;
        }
        if (row.size && start==row.size) {
            co_await out.reply(206,{},ctx.common+fields(row));
            co_return;
        }
        if (row.size) {
            end = std::min(end,row.size-1);
            row.fields["Content-Range"] = "bytes " + std::to_string(start) + "-" +
                std::to_string(end) + "/" + std::to_string(row.size);
            row.fields.erase("Content-MD5");
            row.chunks = slice(row,start,end-start+1);
            row.size = end-start+1;
            status = 206;
            if (ctx.req.get("x-ms-range-get-content-md5")=="true") {
                if (row.size > 4*1024*1024) throw http_error{400,"OutOfRangeInput"};
                string payload;
                response_writer collector{{},[&payload](string_view data)->promise<void>{payload+=data;co_return;}};
                co_await store.send(row,collector);
                unsigned char digest[EVP_MAX_MD_SIZE];
                unsigned int length=0;
                if (!EVP_Digest(payload.data(),payload.size(),digest,&length,EVP_md5(),nullptr))
                    throw std::runtime_error("MD5 failed");
                row.fields["Content-MD5"]=base64({reinterpret_cast<char*>(digest),length});
                row.chunks={};
                row.chunks.push_back({std::make_shared<string>(std::move(payload)),0,row.size});
            }
        }
    }
    auto headers=ctx.common+fields(row)+"Accept-Ranges: bytes\r\n";
    if (out.complete && ctx.req.method=="GET" && row.size<=65536 && row.chunks.size()==1 && row.chunks.front().memory) {
        const auto& part=row.chunks.front();
        co_await out.reply(status,string_view(*part.memory).substr(part.offset,part.size),headers);
        co_return;
    }
    co_await out.begin(status,row.size,headers);
    if (ctx.req.method=="GET") co_await store.send(row,out);
    co_return;
}

bool blank(string_view value) {
    return value.find_first_not_of(" \t\r\n\v\f")==string_view::npos;
}

std::optional<int64_t> blob_date(const std::variant<std::monostate,string,int64_t>& value) {
    if (auto instant=std::get_if<int64_t>(&value)) return *instant;
    auto date=std::get_if<string>(&value);
    if (!date || blank(*date) || date->size()<20 || date->back()!='Z') return {};
    std::tm tm{};
    auto end=strptime(date->c_str(),"%Y-%m-%dT%H:%M:%S",&tm);
    if (!end || end!=date->c_str()+19) return {};
    auto time=timegm(&tm);
    if (iso_date(std::chrono::system_clock::from_time_t(time)).substr(0,19)!=date->substr(0,19)) return {};
    int64_t result=int64_t(time)*1000;
    if (date->size()==20) return result;
    if ((*date)[19]!='.' || date->size()<22 || date->find_first_not_of("0123456789",20)!=date->size()-1) return {};
    int64_t scale=100;
    for (size_t i=20;i<date->size()-1 && scale;i++,scale/=10) result+=((*date)[i]-'0')*scale;
    return result;
}

bool valid_version(const string& version) {
    return version.size()==28 && blob_date(version).has_value();
}

// Pin a local source. Never fetch a URL supplied by the request or resolve
// its host on the network.
static promise<record> local_copy(storage& destination,const context& ctx,checksums* hash) {
    auto source=ctx.req.get("x-ms-copy-source");
    auto scheme=source.find("://");
    if (scheme==string_view::npos) throw http_error{400,"InvalidHeaderValue"};
    source.remove_prefix(scheme+3);
    auto slash=source.find('/');
    if (slash==string_view::npos) throw http_error{400,"InvalidHeaderValue"};
    auto host=lower(source.substr(0,slash));
    auto self=lower(ctx.req.get("host"));
    if (host!=self && !host.starts_with(ctx.account+".blob."))
        throw http_error{404,"CannotVerifyCopySource"};
    http_request request{"GET",string(source.substr(slash)),{{"Host",host}}};
    request.encrypted=ctx.req.get("x-ms-copy-source").starts_with("https://");
    request.oauth=ctx.req.oauth;
    request.path_style=ctx.req.path_style;
    request.loose=ctx.req.loose;
    request.peer=ctx.req.peer;
    context from(request);
    auto& store=*destination.peers->at(from.account);
    const bool cross_account=&store!=&destination;
    if (from.query.contains("snapshot") && from.query.contains("versionid"))
        throw http_error{400,"MutuallyExclusiveQueryParameters"};
    if (from.query.contains("snapshot") && !valid_version(from.query.at("snapshot")))
        throw http_error{400,"InvalidHeaderValue"};
    if (from.query.contains("versionid") && !valid_version(from.query.at("versionid")))
        throw http_error{400,"InvalidQueryParameterValue"};
    if (from.query.contains("sig") && (cross_account || ctx.req.get("x-ms-requires-sync")!="true")) {
        try {
            from.authenticate("blob",store);
            if (ctx.req.get("x-ms-copy-source-tag-option")=="COPY") {
                from.query["comp"]="tags";
                from.authenticate("blob",store);
            }
        } catch (const http_error&) {
            throw http_error{403,"CannotVerifyCopySource"};
        }
    } else if (auto auth=ctx.req.get("x-ms-copy-source-authorization");!auth.empty()) {
        const auto space=auth.find_first_of(" \t");
        if (lower(auth.substr(0,space))!="bearer") throw http_error{400,"InvalidHeaderValue"};
        const auto token=auth.find_first_not_of(" \t",space);
        if (token==string_view::npos) throw http_error{403,"CannotVerifyCopySource"};
        request.fields.emplace_back("Authorization","Bearer "+string(auth.substr(token)));
        try { from.authenticate("blob",store); }
        catch (const http_error&) { throw http_error{403,"CannotVerifyCopySource"}; }
    } else if (cross_account) {
        try { from.authenticate("blob",store); }
        catch (const http_error&) { throw http_error{403,"CannotVerifyCopySource"}; }
    } else if (ctx.query.contains("sig") && ctx.req.get("authorization").empty() &&
               (!ctx.req.get("x-ms-blob-type").empty() || !get(ctx.query,"comp").empty())) {
        throw http_error{403,"CannotVerifyCopySource"};
    }
    string key="b/"+from.path;
    if (from.query.contains("snapshot")) key="s/"+from.path+'\0'+from.query.at("snapshot");
    if (from.query.contains("versionid")) {
        auto desired=from.query.at("versionid");
        if (!store.rows.contains(key) || get(store.rows.at(key).fields,"x-ms-version-id")!=desired)
            key="v/"+from.path+'\0'+desired;
    }
    auto it=store.rows.find(key);
    if (it==store.rows.end()) throw http_error{404,from.query.contains("versionid")?"BlobNotFound":"CannotVerifyCopySource"};
    auto result=it->second;
    auto tier=ctx.req.get("x-ms-access-tier");
    if (tier.empty() && get(result.fields,"x-ms-access-tier")=="Archive")
        throw http_error{409,cross_account?"CannotVerifyCopySource":"BlobArchived"};
    if (!tier.empty() && get(result.fields,"x-ms-blob-type")=="PageBlob") throw http_error{400,"InvalidHeaderValue"};
    auto expected=ctx.req.get("x-ms-source-if-match");
    if (!expected.empty() && expected!="*" && expected!=result.fields["ETag"])
        throw http_error{412,"SourceConditionNotMet"};
    if (auto value=ctx.req.get("x-ms-source-range"); !value.empty()) {
        request.fields.emplace_back("Range",value);
        auto range=range_of(request);
        if (!range) throw http_error{400,"InvalidHeaderValue"};
        auto [start,end]=*range;
        if (start>=result.size) throw http_error{416,"InvalidRange"};
        uint64_t n=std::min(end,result.size-1)-start+1;
        result.chunks=slice(result,start,n);
        result.size=n;
        result.fields.erase("Content-MD5");
        result.fields.erase("@body-md5");
        result.fields.erase("@body-crc");
    }
    for (auto name: {"@lease","@duration","@until","@snapshot","x-ms-lease-duration","x-ms-version-id","x-ms-is-current-version"})
        result.fields.erase(name);
    if (hash) hash->reuse(result);
    const bool compute=hash && hash->required();
    if (cross_account) {
        // Extent offsets belong to one account. Stream pinned bytes into the
        // destination's private allocations before any metadata is published.
        record copied;
        copied.fields=std::move(result.fields);
        response_writer consumer{{},[&](string_view bytes){
            if (compute) hash->add(bytes);
            return destination.append(copied,bytes);
        }};
        co_await store.send(result,consumer);
        co_return copied;
    }
    if (compute) {
        response_writer consumer{{},[&](string_view bytes)->promise<void>{hash->add(bytes);co_return;}};
        co_await store.send(result,consumer);
    }
    co_return result;
}

// Expiry is a projection at request time. Mutating the published record
// would also change the patch base and any checkpoint currently reading it.
static const record* lease_view(const record* current,std::optional<record>& detached) {
    if (!current || !current->fields.contains("@until")) return current;
    detached=*current;
    refresh_lease(*detached);
    return &*detached;
}

static promise<void> serve_blob(storage& store, bool versioning, const context& ctx, body_reader& in, response_writer& out,const version_policy& policy) {
    auto& req=ctx.req;
    auto slash=ctx.path.find('/');
    auto container=ctx.path.substr(0,slash);
    auto container_key="c/"+container;
    const auto comp=get(ctx.query,"comp");
    bool directory=get(ctx.query,"restype")=="container";
    bool read=req.method=="GET" || req.method=="HEAD";
    string snapshot=get(ctx.query,"snapshot");
    string base="b/"+ctx.path;
    string snapshots="s/"+ctx.path+'\0';
    string key=directory?container_key:snapshot.empty()?base:snapshots+snapshot;
    auto version=get(ctx.query,"versionid");
    auto versions="v/"+ctx.path+'\0';
    if (!version.empty()) {
        if (!req.get("x-ms-delete-snapshots").empty()) throw http_error{400,"InvalidHeaderValue"};
        if (!snapshot.empty()) throw http_error{400,"MutuallyExclusiveQueryParameters"};
        if (!valid_version(version)) throw http_error{400,"InvalidQueryParameterValue"};
        if (!store.rows.contains(base) || get(store.rows.at(base).fields,"x-ms-version-id")!=version) key=versions+version;
    }
    record payload;
    string control,integrity;
    const auto type=req.get("x-ms-blob-type");
    const bool writing=req.method=="PUT" && !directory &&
        ((comp.empty() && type=="BlockBlob") || comp=="block" || comp=="appendblock" || comp=="page");
    auto container_it=store.rows.find(container_key);
    auto original=container_it==store.rows.end()?string{}:get(container_it->second.fields,"@identity");
    bool copying=!req.get("x-ms-copy-source").empty();
    if (copying && req.get("content-length")!="0" && !req.get("content-length").empty())
        throw http_error{400,"InvalidHeaderValue"};
    if (copying) {
        if (req.get("x-ms-copy-source-tag-option")=="COPY" && !req.get("x-ms-tags").empty())
            throw http_error{400,"BothUserTagsAndSourceTagsCopyPresentException"};
        if (!(co_await in.next()).empty()) throw http_error{400,"InvalidHeaderValue"};
        expected_checksums expected(req,true,comp);
        if (writing || !req.get("x-ms-source-content-md5").empty() || !req.get("x-ms-source-content-crc64").empty())
            integrity=co_await transfer(store,ctx,in,payload,comp,true,expected);
        else payload=co_await local_copy(store,ctx,nullptr);
    } else if (writing) {
        expected_checksums expected(req,false,comp);
        integrity=co_await transfer(store,ctx,in,payload,comp,false,expected);
    } else control=co_await read_text(in);

    if (comp=="batch" && req.method=="POST") {
        if (req.get("content-type").empty()) throw http_error{400,"MissingRequiredHeader"};
        std::vector<part> requests;
        string boundary="batchresponse_"+identifier();
        string response;
        auto invalid=[&](const string& id,const string& error) {
            return response_part(boundary,id,400,ctx.common+"x-ms-error-code: "+error+"\r\nContent-Type: application/xml\r\n",
                "<Error><Code>"+error+"</Code><Message>"+error+"</Message></Error>");
        };
        try { requests=parse_batch(req,control); }
        catch (const http_error& error) { response=invalid("0",error.code); }
        auto operation=blob_service(store,versioning,{},policy);
        for (const auto& sub:requests) {
            const auto& part=sub.request;
            auto uri=context(part);
            if ((part.method!="DELETE" && !(part.method=="PUT" && get(uri.query,"comp")=="tier")) ||
                uri.path.find('/')==string::npos || !sub.body.empty()) throw http_error{400,"InvalidInput"};
        }
        for (const auto& sub:requests) {
            if (!container.empty() && !context(sub.request).path.starts_with(container+"/")) {
                response+=invalid(sub.id,"InvalidInput");
                continue;
            }
            int code=0;
            string head,body;
            body_reader empty{[]()->promise<string_view>{co_return string_view{};}};
            response_writer capture{
                [&](int status,uint64_t,string_view headers)->promise<void>{code=status;head=headers;co_return;},
                [&](string_view bytes)->promise<void>{body+=bytes;co_return;}
            };
            co_await operation(sub.request,empty,capture);
            response+=response_part(boundary,sub.id,code,head,body);
        }
        response+="--"+boundary+"--\r\n";
        co_await out.reply(202,response,ctx.common+"Content-Type: multipart/mixed; boundary="+boundary+"\r\n");
        co_return;
    }
    if (read && (comp=="blobs" || comp=="list")) {
        // Take the listing after earlier queued mutations have committed. Disk
        // synchronization can suspend a writer after it has accepted a request.
        string body;
        co_await store.transact([&](changes&) {
            if ((comp=="blobs"?!container.empty():directory) && !store.rows.contains(container_key))
                throw http_error{404,"ContainerNotFound"};
            body=comp=="blobs"?find_tags(store,container,ctx.query):list(store,ctx,directory?container:string{});
        });
        co_await out.reply(200,body,ctx.common+"Content-Type: application/xml\r\n");
        co_return;
    }
    if (read) {
        if (!store.rows.contains(container_key)) throw http_error{404,"ContainerNotFound"};
        auto it=store.rows.find(key);
        std::optional<record> detached;
        auto current=lease_view(it==store.rows.end()?nullptr:&it->second,detached);
        if (current) {
            check_lease(req,*current,directory,false);
            if (!tags_match(*current,req.get("x-ms-if-tags"))) throw http_error{412,"ConditionNotMet"};
        }
        if (comp=="blocklist") {
            auto body=block_list(store,ctx,current);
            co_await out.reply(200,body,ctx.common+"Content-Type: application/xml\r\n");
            co_return;
        }
        conditions(req,current,true);
        if (comp=="tags") {
            co_await out.reply(200,tags_xml(*current),ctx.common+"Content-Type: application/xml\r\n");
        } else if (comp=="pagelist") {
            co_await out.reply(200,page_ranges(*current,req),ctx.common+"Content-Type: application/xml\r\n"+
                "x-ms-blob-content-length: "+std::to_string(current->size)+"\r\n");
        } else if (directory && comp=="acl") {
            auto content=get(current->fields,"@acl");
            if (content.empty()) content="<SignedIdentifiers/>";
            co_await out.reply(200,content,ctx.common+fields(*current)+"Content-Type: application/xml\r\n");
        } else if (directory || comp=="metadata") {
            co_await out.reply(200,{},ctx.common+fields(*current));
        } else if (comp.empty()) {
            if (get(current->fields,"x-ms-access-tier")=="Archive" && req.method=="GET") throw http_error{409,"BlobArchived"};
            co_await download(store,ctx,*current,out);
        } else throw http_error{501,"NotImplemented"};
        co_return;
    }

    int status=201;
    string extra;
    append_delta delta;
    co_await store.transact([&](changes& batch) {
        // A concurrent writer can turn a create into an overwrite during upload.
        if (ctx.query.contains("sig") && req.get("authorization").empty()) ctx.authenticate("blob",store);
        if (!directory && (!store.rows.contains(container_key) ||
            get(store.rows.at(container_key).fields,"@identity")!=original)) throw http_error{404,"ContainerNotFound"};
        auto it=store.rows.find(key);
        std::optional<record> detached;
        auto current=lease_view(it==store.rows.end()?nullptr:&it->second,detached);
        if (current) {
            if (!tags_match(*current,req.get("x-ms-if-tags"))) throw http_error{412,"ConditionNotMet"};
            if (comp!="lease") check_lease(req,*current,directory,!directory || req.method=="DELETE");
        }
        if (req.method=="DELETE") {
            if (!current) throw http_error{404,directory?"ContainerNotFound":"BlobNotFound"};
            if (key==base && !version.empty()) throw http_error{403,"OperationNotAllowedOnRootBlob"};
            conditions(req,current,false);
            batch[key]=std::nullopt;
            if (directory) {
                for (string prefix: {"b/","s/","u/","v/"}) erase_prefix(store,batch,prefix+container+"/");
            } else if (snapshot.empty() && version.empty()) {
                auto mode=req.get("x-ms-delete-snapshots");
                auto found=store.rows.lower_bound(snapshots);
                if (mode.empty() && found!=store.rows.end() && found->first.starts_with(snapshots))
                    throw http_error{409,"SnapshotsPresent"};
                if (mode=="only") batch.erase(key);
                else erase_prefix(store,batch,block_prefix(ctx));
                erase_prefix(store,batch,snapshots);
            }
            status=202;
            if (!directory) extra="x-ms-delete-type-permanent: true\r\n";
        } else if (req.method!="PUT") throw http_error{405,"UnsupportedHttpVerb"};
        else if (comp=="tags" || comp=="tier") {
            if (!current) throw http_error{404,"BlobNotFound"};
            auto row=*current;
            if (comp=="tags") {
                set_tags(row,control);
                status=204;
            } else {
                if (get(row.fields,"x-ms-blob-type")!="BlockBlob") throw http_error{409,"InvalidBlobType"};
                row.fields["x-ms-access-tier"]=req.get("x-ms-access-tier");
                row.fields["x-ms-access-tier-inferred"]="false";
                row.fields["x-ms-access-tier-change-time"]=http_date();
                status=200;
            }
            batch[key]=std::move(row);
        } else if (comp=="lease") {
            if (!current) throw http_error{404,directory?"ContainerNotFound":"BlobNotFound"};
            conditions(req,current,false);
            auto row=*current;
            extra=update_headers(row)+change_lease(req,row,status);
            batch[key]=std::move(row);
        } else if (comp=="seal") {
            if (!current) throw http_error{404,"BlobNotFound"};
            if (current->fields.at("x-ms-blob-type")!="AppendBlob") throw http_error{409,"InvalidBlobType"};
            if (get(current->fields,"x-ms-blob-sealed")=="true") throw http_error{409,"BlobAlreadySealed"};
            auto row=*current;
            row.fields["x-ms-blob-sealed"]="true";
            stamp(row);
            extra=update_headers(row);
            batch[key]=std::move(row);
            status=200;
        }
        else if (directory && comp=="acl") {
            if (!current) throw http_error{404,"ContainerNotFound"};
            conditions(req,current,false);
            auto row=*current;
            set_acl(row,control,"racwdxyltfmeiop");
            auto access=req.get("x-ms-blob-public-access");
            if (access.empty()) row.fields.erase("x-ms-blob-public-access");
            else if (access=="blob" || access=="container") row.fields["x-ms-blob-public-access"]=access;
            else throw http_error{400,"InvalidHeaderValue"};
            stamp(row);
            extra=update_headers(row);
            batch[key]=std::move(row);
            status=200;
        }
        else if (directory && comp.empty()) {
            if (current) throw http_error{409,"ContainerAlreadyExists"};
            if (container.size()<3 || container.size()>63) throw http_error{400,"OutOfRangeInput"};
            if (container!="$root" && container!="$web" && (container.starts_with('-') || container.ends_with('-') ||
                container.find("--")!=string::npos || container.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789-")!=string::npos))
                throw http_error{400,"InvalidResourceName"};
            record row;
            initialize(row);
            row.fields["@identity"]=identifier();
            set_properties(req,row);
            auto access=req.get("x-ms-blob-public-access");
            if (!access.empty()) row.fields["x-ms-blob-public-access"]=access;
            extra=update_headers(row);
            batch[key]=std::move(row);
        } else if (comp=="metadata" || comp=="properties") {
            if (!current) throw http_error{404,directory?"ContainerNotFound":"BlobNotFound"};
            conditions(req,current,false);
            auto row=*current;
            if (comp=="metadata") set_metadata(req,row);
            else {
                auto action=req.get("x-ms-sequence-number-action");
                if (!action.empty()) {
                    auto& value=row.fields.at("x-ms-blob-sequence-number");
                    auto n=numeric(value);
                    auto specified=req.get("x-ms-blob-sequence-number");
                    if (action=="increment") ++n;
                    else if (action=="max") n=std::max(n,numeric(specified));
                    else if (action=="update") n=numeric(specified);
                    else throw http_error{400,"InvalidHeaderValue"};
                    value=std::to_string(n);
                    extra+="x-ms-blob-sequence-number: "+value+"\r\n";
                } else if (req.get("x-ms-blob-content-length").empty()) content_properties(req,row);
                if (auto size=req.get("x-ms-blob-content-length"); !size.empty()) {
                    auto length=numeric(size);
                    if (length%512 || row.fields["x-ms-blob-type"]!="PageBlob") throw http_error{400,"InvalidHeaderValue"};
                    if (length>row.size) row.chunks.push_back({nullptr,extent::hole,length-row.size});
                    else {
                        row.chunks=slice(row,0,length);
                        replace_pages(row,length,row.size,true);
                    }
                    row.size=length;
                }
            }
            stamp(row);
            extra+=update_headers(row);
            batch[key]=std::move(row);
            status=200;
        } else if (directory || slash==string::npos || !snapshot.empty()) throw http_error{400,"InvalidOperation"};
        else if (comp=="snapshot") {
            if (!current) throw http_error{404,"BlobNotFound"};
            conditions(req,current,false);
            auto time=iso_date();
            auto copy=*current;
            copy.fields["@snapshot"]=time;
            if (versioning || current->fields.contains("x-ms-version-id")) batch[base]=*current;
            if (std::any_of(req.fields.begin(),req.fields.end(),[](const auto& p){return lower(p.first).starts_with("x-ms-meta-");}))
                set_metadata(req,copy);
            batch[snapshots+time]=std::move(copy);
            extra=update_headers(*current)+"x-ms-snapshot: "+time+"\r\n";
        } else if (comp=="block") {
            auto id=get(ctx.query,"blockid");
            if (id.empty() || id.size()>88 || id.size()%4 || id.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/=")!=string::npos)
                throw http_error{400,"InvalidBlockId"};
            auto prefix=block_prefix(ctx);
            auto first=store.rows.lower_bound(prefix);
            if (first!=store.rows.end() && first->first.starts_with(prefix) &&
                first->first.substr(prefix.size()).find_last_not_of('=')!=id.find_last_not_of('='))
                throw http_error{400,"InvalidBlobOrBlock"};
            extra=integrity;
            batch[prefix+id]=std::move(payload);
        } else if (comp=="appendblock" || comp=="page") {
            if (!current) throw http_error{404,"BlobNotFound"};
            conditions(req,current,false);
            auto row=*current;
            if (comp=="appendblock") {
                if (row.fields["x-ms-blob-type"]!="AppendBlob") throw http_error{409,"InvalidBlobType"};
                if (get(row.fields,"x-ms-blob-sealed")=="true") throw http_error{409,"BlobIsSealed"};
                validate_append_length(payload.size,false,false);
                auto& count=row.fields["x-ms-blob-committed-block-count"];
                const auto blocks=numeric(count);
                if (blocks>=50000) throw http_error{409,"BlockCountExceedsLimit"};
                auto pos=req.get("x-ms-blob-condition-appendpos");
                auto max=req.get("x-ms-blob-condition-maxsize");
                if (!pos.empty() && numeric(pos)!=row.size) throw http_error{412,"AppendPositionConditionNotMet"};
                if (!max.empty() && numeric(max)<row.size+payload.size) throw http_error{412,"MaxBlobSizeConditionNotMet"};
                extra="x-ms-blob-append-offset: "+std::to_string(row.size)+"\r\n";
                delta={key,&it->second,payload.size,payload.chunks.size()};
                row.size+=payload.size;
                metrics::timer adding(metrics::extent_append);
                row.chunks.append(payload.chunks);
                adding.finish(payload.size);
                count=std::to_string(blocks+1);
                extra+="x-ms-blob-committed-block-count: "+count+"\r\n";
            } else {
                if (row.fields["x-ms-blob-type"]!="PageBlob") throw http_error{409,"InvalidBlobType"};
                auto seq=numeric(row.fields.at("x-ms-blob-sequence-number"));
                for (auto op : {"eq","lt","le"}) {
                    auto value=req.get(string("x-ms-if-sequence-number-")+op);
                    if (value.empty()) continue;
                    auto n=numeric(value);
                    if (string_view(op)=="eq"?seq!=n:string_view(op)=="lt"?seq>=n:seq>n)
                        throw http_error{412,"SequenceNumberConditionNotMet"};
                }
                update_pages(row,req,payload);
                extra="x-ms-blob-sequence-number: "+std::to_string(seq)+"\r\n";
            }
            stamp(row);
            extra+=update_headers(row)+integrity;
            batch[key]=std::move(row);
        } else if (comp.empty() || comp=="blocklist") {
            if (current && req.get("if-none-match")=="*") throw http_error{409,"BlobAlreadyExists"};
            conditions(req,current,false);
            auto row=std::move(payload);
            initialize(row);
            if (!copying || req.get("x-ms-copy-source-tag-option")!="COPY") {
                if (copying) std::erase_if(row.fields,[](const auto& field){return field.first.starts_with("@tag/");});
                inline_tags(row,req.get("x-ms-tags"));
            }
            if (current) row.fields["x-ms-creation-time"]=current->fields.at("x-ms-creation-time");
            if (current && get(current->fields,"x-ms-lease-status")=="locked")
                for (auto name: {"@lease","@duration","@until","x-ms-lease-status","x-ms-lease-state","x-ms-lease-duration"})
                    if (current->fields.contains(name)) row.fields[name]=current->fields.at(name);
            if (copying && std::any_of(req.fields.begin(),req.fields.end(),[](auto& h){return lower(h.first).starts_with("x-ms-meta-");}))
                set_metadata(req,row);
            else set_properties(req,row);
            if (!copying || !type.empty()) {
                content_properties(req,row,copying && req.get("x-ms-copy-source-blob-properties")!="false");
                row.fields["x-ms-blob-type"]=type;
                if (type!="BlockBlob") {
                    row.fields.erase("@body-md5");
                    row.fields.erase("@body-crc");
                }
            }
            if (copying && !type.empty()) {
                extra=integrity;
            } else if (copying) {
                auto id=identifier();
                row.fields["x-ms-copy-id"]=id;
                row.fields["x-ms-copy-status"]="success";
                row.fields["x-ms-copy-source"]=req.get("x-ms-copy-source");
                row.fields["x-ms-copy-completion-time"]=http_date();
                row.fields["x-ms-copy-progress"]=std::to_string(row.size)+"/"+std::to_string(row.size);
                if (type.empty()) {
                    status=202;
                    extra="x-ms-copy-id: "+id+"\r\nx-ms-copy-status: success\r\n";
                    if (!req.get("x-ms-source-content-md5").empty()) extra+="Content-MD5: "+row.fields["Content-MD5"]+"\r\n";
                }
            } else if (comp=="blocklist") {
                row.fields["x-ms-blob-type"]="BlockBlob";
                assemble(store,ctx,current,control,row);
            } else if (type=="PageBlob") {
                auto n=numeric(req.get("x-ms-blob-content-length"));
                if (n%512) throw http_error{400,"InvalidHeaderValue"};
                if (n) row.chunks.push_back({nullptr,extent::hole,n});
                row.size=n;
                auto seq=req.get("x-ms-blob-sequence-number");
                row.fields["x-ms-blob-sequence-number"]=seq.empty()?"0":std::to_string(numeric(seq));
                extra="x-ms-blob-sequence-number: "+row.fields["x-ms-blob-sequence-number"]+"\r\n";
            } else if (type=="AppendBlob") {
                validate_append_length(control.size(),true,req.loose);
                row.fields["x-ms-blob-committed-block-count"]="0";
                row.fields["x-ms-blob-sealed"]="false";
            }
            else if (type=="BlockBlob") extra=integrity;
            else throw http_error{400,"InvalidBlobType"};
            if (row.fields["x-ms-blob-type"]=="BlockBlob") {
                auto tier=req.get("x-ms-access-tier");
                row.fields["x-ms-access-tier"]=tier.empty()?"Hot":string(tier);
                row.fields["x-ms-access-tier-inferred"]=tier.empty()?"true":"false";
            }
            if (versioning || (current && current->fields.contains("x-ms-version-id"))) {
                auto old=store.rows.lower_bound(versions);
                auto previous=current;
                if (!previous && old!=store.rows.end() && old->first.starts_with(versions)) previous=&old->second;
                if (previous && get(previous->fields,"x-ms-blob-type")!=row.fields.at("x-ms-blob-type"))
                    throw http_error{409,"InvalidBlobType"};
            }
            extra+=update_headers(row);
            erase_prefix(store,batch,block_prefix(ctx));
            batch[key]=std::move(row);
        } else throw http_error{501,"NotImplemented"};
        if (key==base && batch.contains(base) && version.empty() &&
            (comp.empty() || comp=="blocklist" || comp=="metadata" || comp=="snapshot")) {
            if (current && (versioning || current->fields.contains("x-ms-version-id"))) {
                auto old=*current;
                old.fields.erase("x-ms-is-current-version");
                old.fields["x-ms-lease-state"]="available";
                old.fields["x-ms-lease-status"]="unlocked";
                auto id=get(old.fields,"x-ms-version-id");
                if (id.empty()) old.fields["x-ms-version-id"]=id=iso_date();
                batch[versions+id]=std::move(old);
            }
            if (batch[base] && versioning) {
                auto time=iso_date();
                auto& fields=batch[base]->fields;
                fields["x-ms-version-id"]=time;
                fields["x-ms-is-current-version"]="true";
                extra+="x-ms-version-id: "+time+"\r\n";
            } else if (batch[base]) {
                batch[base]->fields.erase("x-ms-version-id");
                batch[base]->fields.erase("x-ms-is-current-version");
            }
        }
        if (comp!="lease" && batch.contains(key) && batch[key]) {
            auto& properties=batch[key]->fields;
            if (get(properties,"x-ms-lease-status")=="unlocked") {
                properties.erase("@lease");
                properties.erase("@duration");
                properties["x-ms-lease-state"]="available";
            }
        }
    },comp=="appendblock"?&delta:nullptr);
    co_await out.reply(status,{},ctx.common+extra);
}

handler blob_service(storage& store,bool versioning,string config,version_policy policy) {
    return azure_service(store,[&store,versioning,config=std::move(config),policy=std::move(policy)](const context& ctx, body_reader& in, response_writer& out)->promise<void> {
        bool enabled=versioning;
        if (policy) enabled=co_await policy(ctx);
        else if (!config.empty()) {
            auto data=co_await store.read_config(config);
            enabled=versioning_enabled(data,store.owner);
        }
        co_await serve_blob(store,enabled,ctx,in,out,policy);
    });
}
} // namespace fasrite
