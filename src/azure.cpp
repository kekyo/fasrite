#include "azure.h"
#include <openssl/evp.h>
#include <openssl/rand.h>
#include <algorithm>
#include <array>
#include <charconv>
#include <cmath>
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

string decode(string_view text) {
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
        if (c < 32 || c == 127) throw http_error{400, "InvalidUri"};
        result += static_cast<char>(c);
    }
    return result;
}

context::context(const http_request& request) : req(request), id(identifier()) {
    string_view target(req.target);
    auto q = target.find('?');
    raw_path = target.substr(0,q);
    auto host = lower(req.get("host"));
    if (host.starts_with(string(account) + ".")) path = decode(string_view(raw_path).substr(1));
    else {
        auto prefix = "/" + string(account);
        if (raw_path != prefix && !raw_path.starts_with(prefix + "/")) throw http_error{400, "InvalidUri"};
        if (raw_path != prefix) path = decode(string_view(raw_path).substr(prefix.size()+1));
    }
    if (q != string::npos) {
        target.remove_prefix(q+1);
        while (!target.empty()) {
            auto end = target.find('&');
            auto part = target.substr(0, end);
            auto eq = part.find('=');
            string name = lower(decode(part.substr(0,eq)));
            string value(eq == string::npos ? "" : part.substr(eq+1));
            std::replace(value.begin(), value.end(), '+', ' ');
            query[name] = decode(value);
            if (end == string::npos) break;
            target.remove_prefix(end+1);
        }
    }
    common = "Date: " + http_date() + "\r\nx-ms-version: 2026-10-06\r\nx-ms-request-id: " + id + "\r\n";
    auto client = req.get("x-ms-client-request-id");
    if (!client.empty()) common += "x-ms-client-request-id: " + string(client) + "\r\n";
}

// Azurite's documented, public development key is only for the loopback emulator.
static string sign(string_view text) {
    static const auto key = [] {
        const string encoded = "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";
        std::array<unsigned char, 66> data{};
        if (EVP_DecodeBlock(data.data(), reinterpret_cast<const unsigned char*>(encoded.data()),
                            encoded.size()) != 66) throw std::runtime_error("Invalid account key");
        return data;
    }();
    unsigned char mac[32];
    size_t n = 0;
    if (!EVP_Q_mac(nullptr, "HMAC", nullptr, "SHA256", nullptr, key.data(), 64,
        reinterpret_cast<const unsigned char*>(text.data()), text.size(), mac, sizeof(mac), &n))
        throw std::runtime_error("Signing failed");
    return base64({reinterpret_cast<const char*>(mac), n});
}

void context::authenticate() const {
    auto date = req.get("x-ms-date");
    const string timestamp(date.empty() ? req.get("date") : date);
    std::tm tm{};
    auto end = strptime(timestamp.c_str(), "%a, %d %b %Y %H:%M:%S GMT", &tm);
    if (!end || *end || std::abs(std::difftime(std::time(nullptr), timegm(&tm))) > 900)
        throw http_error{403, "AuthenticationFailed"};

    string text = req.method + "\n";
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
    const string expected = "SharedKey " + string(account) + ":" + sign(text);
    auto actual = req.get("authorization");
    if (actual.size() != expected.size() || CRYPTO_memcmp(actual.data(), expected.data(), actual.size()) != 0)
        throw http_error{403, "AuthorizationFailure"};
}

handler azure_service(std::function<promise<void>(const context&, body_reader&, response_writer&)> operation) {
    return [operation = std::move(operation)](const http_request& req, body_reader& in,
                                              response_writer& out) -> promise<void> {
        context ctx(req);
        http_error failure{};
        try {
            ctx.authenticate();
            co_await operation(ctx, in, out);
            co_return;
        } catch (const http_error& error) {
            failure = error;
        }
        auto message=failure.code;
        if (failure.code=="ConditionNotMet") message="The condition specified using HTTP conditional header(s) is not met.";
        if (failure.code=="BlobIsSealed") message="The specified blob is sealed, and its contents can't be modified unless the blob is re-created after a delete.";
        if (failure.code=="InvalidResourceName") message="The specified resource name contains invalid characters.";
        if (failure.code=="OutOfRangeInput") message="The specified resource name length is not within the permissible limits.";
        string details;
        if (failure.code=="InvalidHeaderValue") {
            message="The value for one of the HTTP headers is not in the correct format.";
            if (auto value=req.get("x-ms-proposed-lease-id"); !value.empty())
                details="<HeaderName>x-ms-proposed-lease-id</HeaderName><HeaderValue>"+xml(value)+"</HeaderValue>";
        }
        const string body = "<?xml version=\"1.0\" encoding=\"utf-8\"?><Error><Code>" + failure.code +
            "</Code><Message>" + xml(message) + "\nRequestId:" + ctx.id + "\nTime:" + iso_date() + "</Message>"+details+"</Error>";
        co_await out.reply(failure.status, body, ctx.common + "Content-Type: application/xml\r\nx-ms-error-code: " + failure.code + "\r\n");
    };
}
} // namespace fasrite
