#include "http.h"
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
        for (int i = 1; i < argc; ++i) {
            const string_view option = argv[i];
            if (option == "--echo") benchmark = true;
            else if (option == "--port" && i + 1 < argc) {
                const string_view arg = argv[++i];
                auto end = arg.data() + arg.size();
                auto result = std::from_chars(arg.data(), end, port);
                if (result.ec != std::errc{} || result.ptr != end) throw std::invalid_argument("Invalid port");
            } else throw std::invalid_argument("Usage: fasrite --echo [--port PORT]");
        }
        if (!benchmark) throw std::invalid_argument("Specify --echo");
        cardio::dispatcher_host dispatcher;
        cardio::io_uring io(1024);
        auto server = listen_http(io, port, echo);
        dispatcher.park();
        (void)server.try_result();
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
