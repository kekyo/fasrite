#include "storage.h"
#include <charconv>
#include <iostream>

using namespace fasrite;

static promise<void> echo(const http_request&, body_reader& in, response_writer& out) {
    string body;
    for (;;) {
        auto part = co_await in.next();
        if (part.empty()) break;
        if (body.size() + part.size() > 64 * 1024 * 1024) throw http_error{413, "RequestBodyTooLarge"};
        body.append(part);
    }
    co_await out.reply(200, body);
}

int main(int argc, char** argv) {
    try {
        uint16_t port = 10000;
        bool benchmark = false;
        bool versioning = false;
        string location, service="blob";
        security options;
        for (int i = 1; i < argc; ++i) {
            const string_view option = argv[i];
            if (option == "--echo") benchmark = true;
            else if (option == "--versioning") versioning = true;
            else if (option == "--service" && i+1 < argc) service = argv[++i];
            else if (option == "--cert" && i+1 < argc) options.cert = argv[++i];
            else if (option == "--key" && i+1 < argc) options.key = argv[++i];
            else if (option == "--oauth" && i+1 < argc && string_view(argv[++i])=="basic") options.oauth = true;
            else if (option == "--location" && i+1 < argc) location = argv[++i];
            else if (option == "--port" && i + 1 < argc) {
                const string_view arg = argv[++i];
                auto end = arg.data() + arg.size();
                auto result = std::from_chars(arg.data(), end, port);
                if (result.ec != std::errc{} || result.ptr != end) throw std::invalid_argument("Invalid port");
            } else throw std::invalid_argument("Usage: fasrite [--echo] [--service blob|queue|table] [--port PORT] [--location DIR] [--versioning] [--cert PEM --key PEM [--oauth basic]]");
        }
        if (options.cert.empty()!=options.key.empty() || (options.oauth && options.cert.empty()))
            throw std::invalid_argument("TLS requires --cert and --key. Basic OAuth requires TLS.");
        cardio::dispatcher_host dispatcher;
        cardio::io_uring io(1024);
        storage store(io);
        if (service!="blob" && service!="queue" && service!="table") throw std::invalid_argument("Unknown service");
        auto recovery = store.restore(location, service);
        dispatcher.park();
        if (!recovery.try_result()) throw std::runtime_error("Incomplete recovery");
        auto server = listen_http(io, port, benchmark ? handler(echo) : service=="table" ? table_service(store) : service=="queue" ? queue_service(store) : blob_service(store,versioning), options);
        dispatcher.park();
        (void)server.try_result();
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
