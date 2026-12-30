#include "azure.h"
#include <algorithm>
#include <charconv>
#include <openssl/evp.h>

namespace fasrite {

static string fields(const record& row) {
    string result;
    for (auto& [name,value] : row.fields) {
        if (!name.starts_with('@')) result += name + ": " + value + "\r\n";
    }
    return result;
}

static void stamp(record& row) {
    row.fields["ETag"] = "\"" + identifier() + "\"";
    row.fields["Last-Modified"] = http_date();
}

static void set_properties(const http_request& req, record& row) {
    for (auto& [key,value] : req.fields) {
        auto name = lower(key);
        if (!name.starts_with("x-ms-meta-")) continue;
        auto property = name.substr(10);
        if (property.empty() || std::isdigit(static_cast<unsigned char>(property[0])) ||
            !std::all_of(property.begin(), property.end(), [](unsigned char c) {
                return std::isalnum(c) || c == '_';
            })) throw http_error{400, "InvalidMetadata"};
        row.fields[key] = value;
    }
}

static promise<void> empty_body(body_reader& in) {
    if (!(co_await in.next()).empty()) throw http_error{400, "InvalidOperation"};
}

static promise<void> upload(storage& store, const http_request& req, body_reader& in, record& row) {
    auto expected = req.get("x-ms-blob-content-md5");
    if (expected.empty()) expected = req.get("content-md5");
    auto crc_header = req.get("x-ms-content-crc64");
    std::unique_ptr<EVP_MD_CTX,decltype(&EVP_MD_CTX_free)> md(EVP_MD_CTX_new(), EVP_MD_CTX_free);
    if (!md || !EVP_DigestInit_ex2(md.get(),EVP_md5(),nullptr)) throw std::runtime_error("MD5 unavailable");
    uint64_t crc = 0;
    for (;;) {
        auto part = co_await in.next();
        if (part.empty()) break;
        if (!EVP_DigestUpdate(md.get(),part.data(),part.size())) throw std::runtime_error("MD5 update failed");
        if (!crc_header.empty()) crc = crc64(part,crc);
        co_await store.append(row,part);
    }
    unsigned char digest[EVP_MAX_MD_SIZE];
    unsigned int size = 0;
    if (!EVP_DigestFinal_ex(md.get(),digest,&size)) throw std::runtime_error("MD5 finalization failed");
    auto hash = base64({reinterpret_cast<char*>(digest),size});
    if (!expected.empty() && !crc_header.empty()) throw http_error{400,"BothCrc64AndMd5HeaderPresent"};
    if (!expected.empty() && expected != hash) {
        if (expected.size() != 24 || !expected.ends_with("==")) throw http_error{400,"InvalidMd5"};
        throw http_error{400,"Md5Mismatch"};
    }
    if (!crc_header.empty()) {
        string little;
        for (int i = 0; i < 8; ++i) little += static_cast<char>(crc >> (8*i));
        if (crc_header != base64(little)) throw http_error{400,"Crc64Mismatch"};
    }
    row.fields["Content-MD5"] = hash;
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

static std::vector<extent> slice(const record& row, uint64_t start, uint64_t size) {
    std::vector<extent> result;
    for (auto& part : row.chunks) {
        if (!size) break;
        if (start >= part.size) {
            start -= part.size;
            continue;
        }
        auto n = std::min(size,part.size - start);
        result.push_back({part.memory,part.offset + start,n});
        size -= n;
        start = 0;
    }
    return result;
}

static promise<void> serve_blob(storage& store, const context& ctx, body_reader& in, response_writer& out) {
    auto& req = ctx.req;
    auto slash = ctx.path.find('/');
    auto container = ctx.path.substr(0, slash);
    auto key = "c/" + container;
    auto comp = get(ctx.query, "comp");
    if (get(ctx.query, "restype") == "container" && comp.empty()) {
        co_await empty_body(in);
        if (req.method == "PUT") {
            auto guard = std::move(co_await store.writer.lock());
            if (container.size() < 3 || container.size() > 63) throw http_error{400, "OutOfRangeInput"};
            if (store.rows.contains(key)) throw http_error{409, "ContainerAlreadyExists"};
            record row;
            stamp(row);
            set_properties(req, row);
            changes batch;
            batch[key] = row;
            co_await store.commit(std::move(batch));
            guard.release();
            co_await out.reply(201, {}, ctx.common + fields(row));
            co_return;
        }
        if (!store.rows.contains(key)) throw http_error{404, "ContainerNotFound"};
        if (req.method == "DELETE") {
            auto guard = std::move(co_await store.writer.lock());
            if (!store.rows.contains(key)) throw http_error{404, "ContainerNotFound"};
            changes batch;
            batch[key] = std::nullopt;
            auto prefix = "b/" + container + "/";
            auto current = store.rows.lower_bound(prefix);
            while (current != store.rows.end() && current->first.starts_with(prefix))
                batch[(current++)->first] = std::nullopt;
            co_await store.commit(std::move(batch));
            guard.release();
            co_await out.reply(202, {}, ctx.common);
            co_return;
        }
        if (req.method == "HEAD" || req.method == "GET") {
            co_await out.reply(200, {}, ctx.common + fields(store.rows.at(key)));
            co_return;
        }
    }
    if (!store.rows.contains(key)) throw http_error{404, "ContainerNotFound"};
    if (slash == string::npos || !comp.empty()) throw http_error{501, "NotImplemented"};
    const auto blob = "b/" + ctx.path;
    if (req.method == "PUT") {
        if (req.get("x-ms-blob-type") != "BlockBlob") throw http_error{400, "InvalidBlobType"};
        record row;
        set_properties(req, row);
        row.fields["x-ms-blob-type"] = "BlockBlob";
        row.fields["Content-Type"] = req.get("content-type").empty() ? "application/octet-stream" : req.get("content-type");
        for (string name : {"content-type", "cache-control", "content-disposition", "content-language", "content-encoding"}) {
            auto value = req.get("x-ms-blob-" + name);
            if (!value.empty()) {
                if (name == "content-type") name = "Content-Type";
                row.fields[name] = value;
            }
        }
        const auto container_id = store.rows.at(key).fields.at("ETag");
        co_await upload(store,req,in,row);
        auto guard = std::move(co_await store.writer.lock());
        if (!store.rows.contains(key) || store.rows.at(key).fields.at("ETag") != container_id)
            throw http_error{404, "ContainerNotFound"};
        stamp(row);
        auto extra = "ETag: " + row.fields["ETag"] + "\r\nLast-Modified: " + row.fields["Last-Modified"] + "\r\n";
        extra += "Content-MD5: " + row.fields["Content-MD5"] + "\r\n";
        changes batch;
        batch[blob] = std::move(row);
        co_await store.commit(std::move(batch));
        guard.release();
        co_await out.reply(201, {}, ctx.common + extra + "x-ms-request-server-encrypted: true\r\n");
        co_return;
    }
    co_await empty_body(in);
    if (!store.rows.contains(blob)) throw http_error{404, "BlobNotFound"};
    if (req.method == "GET" || req.method == "HEAD") {
        // Keep a stable view even if another request replaces or deletes the blob.
        auto row = store.rows.at(blob);
        auto range = range_of(req);
        int status = 200;
        if (req.method == "GET" && range) {
            auto [start,end] = *range;
            if (start > row.size || (row.size && start == row.size)) throw http_error{416,"InvalidRange"};
            if (row.size) {
                end = std::min(end,row.size-1);
                row.fields["Content-Range"] = "bytes " + std::to_string(start) + "-" +
                    std::to_string(end) + "/" + std::to_string(row.size);
                row.fields.erase("Content-MD5");
                row.chunks = slice(row,start,end-start+1);
                row.size = end-start+1;
                status = 206;
            }
        }
        co_await out.begin(status, row.size, ctx.common + fields(row) + "Accept-Ranges: bytes\r\n");
        if (req.method == "GET") co_await store.send(row,out);
        co_return;
    }
    if (req.method == "DELETE") {
        auto guard = std::move(co_await store.writer.lock());
        if (!store.rows.contains(blob)) throw http_error{404, "BlobNotFound"};
        changes batch;
        batch[blob] = std::nullopt;
        co_await store.commit(std::move(batch));
        guard.release();
        co_await out.reply(202, {}, ctx.common);
        co_return;
    }
    throw http_error{501, "NotImplemented"};
}

handler blob_service(storage& store) {
    return azure_service([&store](const context& ctx, body_reader& in, response_writer& out) {
        return serve_blob(store, ctx, in, out);
    });
}
} // namespace fasrite
