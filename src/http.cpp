#include "http.h"
#include <llhttp.h>
#include <arpa/inet.h>
#include <netinet/tcp.h>
#include <unistd.h>
#include <array>
#include <chrono>
#include <iostream>
#include <memory>
#include <system_error>

namespace fasrite {

string lower(string_view value) {
    string result(value);
    for (auto& c : result) if ('A' <= c && c <= 'Z') c += 'a' - 'A';
    return result;
}

string_view http_request::get(string_view name) const {
    for (const auto& [key, value] : fields) {
        if (key.size() == name.size() && lower(key) == name) return value;
    }
    return {};
}

promise<void> response_writer::reply(int status, string_view body, string_view fields) const {
    co_await begin(status, body.size(), fields);
    if (!body.empty()) co_await write(body);
}

static const char* reason(int status) {
    switch (status) {
        case 200: return "OK";
        case 201: return "Created";
        case 202: return "Accepted";
        case 204: return "No Content";
        case 206: return "Partial Content";
        case 304: return "Not Modified";
        case 400: return "Bad Request";
        case 403: return "Forbidden";
        case 404: return "Not Found";
        case 405: return "Method Not Allowed";
        case 409: return "Conflict";
        case 412: return "Precondition Failed";
        case 413: return "Content Too Large";
        case 416: return "Range Not Satisfiable";
        case 417: return "Expectation Failed";
        case 431: return "Request Header Fields Too Large";
        case 501: return "Not Implemented";
        default: return "Internal Server Error";
    }
}

static int checked(int value) {
    if (value < 0) throw std::system_error(errno, std::generic_category());
    return value;
}

static int completed(cardio::io_uring_completion result) {
    if (result.result < 0) throw std::system_error(-result.result, std::generic_category());
    return result.result;
}

struct socket_handle {
    int fd;
    explicit socket_handle(int value) : fd(value) {}
    socket_handle(const socket_handle&) = delete;
    socket_handle& operator=(const socket_handle&) = delete;
    ~socket_handle() { ::close(fd); }
};

struct activity {
    int fd;
    std::chrono::steady_clock::time_point last = std::chrono::steady_clock::now();
};

// Shutdown wakes the outstanding recv/send. The coroutine still owns its buffer
// and descriptor until the kernel completion arrives, even on timeout.
static promise<void> watch(std::weak_ptr<activity> weak) {
    uint64_t delay = 60000;
    for (;;) {
        co_await cardio::promises::delay(delay);
        auto active = weak.lock();
        if (!active) co_return;
        const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - active->last).count();
        if (elapsed >= 60000) {
            ::shutdown(active->fd, SHUT_RDWR);
            co_return;
        }
        delay = 60000 - elapsed;
    }
}

class connection {
    cardio::io_uring& io;
    socket_handle socket;
    std::shared_ptr<activity> active;
    std::array<char, 65536> buffer;
    size_t offset = 0, available = 0;
    llhttp_t parser{};
    http_request req;
    string key, value, body;
    bool headers_done = false, done = false, keep = false, started = false, expect = false, omit_body = false;

    static connection& from(llhttp_t* parser) {
        return *static_cast<connection*>(parser->data);
    }

    static llhttp_settings_t settings() {
        llhttp_settings_t callbacks;
        llhttp_settings_init(&callbacks);
        callbacks.on_url = [](llhttp_t* p, const char* text, size_t n) {
            from(p).req.target.append(text, n);
            return 0;
        };
        callbacks.on_header_field = [](llhttp_t* p, const char* text, size_t n) {
            if (!from(p).headers_done) from(p).key.append(text, n);
            return 0;
        };
        callbacks.on_header_value = [](llhttp_t* p, const char* text, size_t n) {
            if (!from(p).headers_done) from(p).value.append(text, n);
            return 0;
        };
        callbacks.on_header_value_complete = [](llhttp_t* p) {
            auto& c = from(p);
            if (!c.headers_done) {
                c.req.fields.emplace_back(std::move(c.key), std::move(c.value));
                c.key.clear();
                c.value.clear();
            }
            return 0;
        };
        callbacks.on_headers_complete = [](llhttp_t* p) {
            auto& c = from(p);
            c.req.method = llhttp_method_name(static_cast<llhttp_method_t>(llhttp_get_method(p)));
            c.keep = llhttp_should_keep_alive(p);
            c.headers_done = true;
            return int(HPE_PAUSED);
        };
        callbacks.on_body = [](llhttp_t* p, const char* text, size_t n) {
            from(p).body.append(text, n);
            return 0;
        };
        callbacks.on_message_complete = [](llhttp_t* p) {
            from(p).done = true;
            return int(HPE_PAUSED);
        };
        return callbacks;
    }

    promise<void> receive() {
        const int n = co_await io.submit<int>([this](io_uring_sqe* sqe) {
            io_uring_prep_recv(sqe, socket.fd, buffer.data(), buffer.size(), 0);
        }, completed);
        if (!n) throw std::system_error(ECONNRESET, std::generic_category());
        active->last = std::chrono::steady_clock::now();
        available = n;
        offset = 0;
    }

    promise<void> send(string_view data) {
        while (!data.empty()) {
            auto part = data.substr(0, 1024 * 1024);
            int n = co_await io.submit<int>([this, part](io_uring_sqe* sqe) {
                io_uring_prep_send(sqe, socket.fd, part.data(), part.size(), MSG_NOSIGNAL);
            }, completed);
            if (n == 0) throw std::system_error(EPIPE, std::generic_category());
            active->last = std::chrono::steady_clock::now();
            data.remove_prefix(n);
        }
    }

    size_t parse() {
        const auto start = buffer.data() + offset;
        const auto result = llhttp_execute(&parser, start, available);
        size_t consumed = available;
        if (result == HPE_PAUSED) {
            consumed = llhttp_get_error_pos(&parser) - start;
            llhttp_resume(&parser);
        } else if (result != HPE_OK) {
            throw http_error{400, "InvalidHttpRequest"};
        }
        available -= consumed;
        offset += consumed;
        return consumed;
    }

    promise<string_view> read_body() {
        if (expect) {
            expect = false;
            co_await send("HTTP/1.1 100 Continue\r\n\r\n");
        }
        body.clear();
        while (!done) {
            // Resume even with zero bytes so llhttp can finish an empty message.
            parse();
            if (!body.empty() || done) break;
            co_await receive();
        }
        co_return string_view(body);
    }

    promise<void> begin(int status, uint64_t size, string_view fields) {
        if (started) throw std::logic_error("Response already started");
        started = true;
        omit_body = req.method == "HEAD" || status == 204 || status == 304;
        keep = keep && done;
        string head = "HTTP/1.1 " + std::to_string(status) + " " + reason(status) + "\r\n";
        if (status != 204 && status != 304) head += "Content-Length: " + std::to_string(size) + "\r\n";
        head += fields;
        head += keep ? "\r\n" : "Connection: close\r\n\r\n";
        co_await send(head);
    }

    promise<void> run(const handler& handle) {
        static const auto callbacks = settings();
        do {
            llhttp_init(&parser, HTTP_REQUEST, &callbacks);
            parser.data = this;
            req = {};
            headers_done = done = keep = started = expect = false;
            size_t bytes = 0;
            while (!headers_done) {
                if (!available) co_await receive();
                bytes += parse();
                if (bytes > buffer.size()) throw http_error{431, "RequestHeaderTooLarge"};
            }
            if (llhttp_get_upgrade(&parser)) throw http_error{400, "UnsupportedUpgrade"};
            if (auto field = req.get("expect"); !field.empty()) {
                if (lower(field) != "100-continue") throw http_error{417, "UnsupportedExpectation"};
                expect = true;
            }
            body_reader in{[this] { return read_body(); }};
            response_writer out{
                [this](int status, uint64_t n, string_view fields) { return begin(status, n, fields); },
                [this](string_view data) { return send(omit_body ? string_view{} : data); }
            };
            co_await handle(req, in, out);
        } while (keep);
    }

    connection(cardio::io_uring& queue, int fd)
        : io(queue), socket(fd), active(std::make_shared<activity>(activity{fd})) {}

public:
    static promise<void> serve(cardio::io_uring& io, int fd, const handler& handle) {
        connection client(io, fd);
        cardio::fire_and_forget(watch(client.active));
        int status = 0;
        try {
            co_await client.run(handle);
        } catch (const http_error& error) {
            status = error.status;
        } catch (const std::system_error& error) {
            if (error.code().value() == ECONNRESET || error.code().value() == EPIPE) co_return;
            std::cerr << error.what() << '\n';
            status = 500;
        } catch (const std::exception& error) {
            std::cerr << error.what() << '\n';
            status = 500;
        }
        if (status && !client.started) {
            client.keep = false;
            try {
                co_await client.begin(status, 0, {});
            } catch (const std::system_error&) {
                // The peer may have closed while the error was being sent.
            }
        }
    }
};

promise<void> listen_http(cardio::io_uring& io, uint16_t port, handler handle) {
    socket_handle listener(checked(::socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0)));
    const int yes = 1;
    checked(setsockopt(listener.fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes)));
    checked(setsockopt(listener.fd, IPPROTO_TCP, TCP_NODELAY, &yes, sizeof(yes)));
    sockaddr_in address{};
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    address.sin_port = htons(port);
    auto addr = reinterpret_cast<sockaddr*>(&address);
    socklen_t length = sizeof(address);
    checked(::bind(listener.fd, addr, length));
    checked(::listen(listener.fd, SOMAXCONN));
    checked(::getsockname(listener.fd, addr, &length));
    std::cout << "Listening on 127.0.0.1:" << ntohs(address.sin_port) << std::endl;
    for (;;) {
        int fd = co_await io.submit<int>([&listener](io_uring_sqe* sqe) {
            io_uring_prep_accept(sqe, listener.fd, nullptr, nullptr, SOCK_CLOEXEC);
        }, completed);
        cardio::fire_and_forget(connection::serve(io, fd, handle));
    }
}
} // namespace fasrite
