#include "azure.h"
#include <algorithm>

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

static promise<void> serve_blob(storage& store, const context& ctx, body_reader& in, response_writer& out) {
    auto& req = ctx.req;
    auto slash = ctx.path.find('/');
    auto container = ctx.path.substr(0, slash);
    auto key = "c/" + container;
    auto comp = get(ctx.query, "comp");
    if (get(ctx.query, "restype") == "container" && comp.empty()) {
        co_await empty_body(in);
        if (req.method == "PUT") {
            if (container.size() < 3 || container.size() > 63) throw http_error{400, "OutOfRangeInput"};
            if (store.rows.contains(key)) throw http_error{409, "ContainerAlreadyExists"};
            record row;
            stamp(row);
            set_properties(req, row);
            store.rows.emplace(key, row);
            co_await out.reply(201, {}, ctx.common + fields(row));
            co_return;
        }
        if (!store.rows.contains(key)) throw http_error{404, "ContainerNotFound"};
        if (req.method == "DELETE") {
            store.rows.erase(key);
            auto prefix = "b/" + container + "/";
            auto current = store.rows.lower_bound(prefix);
            while (current != store.rows.end() && current->first.starts_with(prefix))
                current = store.rows.erase(current);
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
        for (;;) {
            auto part = co_await in.next();
            if (part.empty()) break;
            row.chunks.push_back({std::make_shared<string>(part), 0, part.size()});
            row.size += part.size();
        }
        if (!store.rows.contains(key)) throw http_error{404, "ContainerNotFound"};
        stamp(row);
        auto extra = "ETag: " + row.fields["ETag"] + "\r\nLast-Modified: " + row.fields["Last-Modified"] + "\r\n";
        store.rows.insert_or_assign(blob, std::move(row));
        co_await out.reply(201, {}, ctx.common + extra + "x-ms-request-server-encrypted: true\r\n");
        co_return;
    }
    co_await empty_body(in);
    if (!store.rows.contains(blob)) throw http_error{404, "BlobNotFound"};
    if (req.method == "GET" || req.method == "HEAD") {
        // Keep a stable view even if another request replaces or deletes the blob.
        auto row = store.rows.at(blob);
        co_await out.begin(200, row.size, ctx.common + fields(row) + "Accept-Ranges: bytes\r\n");
        if (req.method == "GET") {
            for (auto& chunk : row.chunks)
                co_await out.write(string_view(*chunk.memory).substr(chunk.offset,chunk.size));
        }
        co_return;
    }
    if (req.method == "DELETE") {
        store.rows.erase(blob);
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
