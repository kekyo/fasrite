/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include "http.h"
#ifdef FASRITE_MEMCHECK
#include <valgrind/memcheck.h>
#endif
#include "metrics.h"
#include <llhttp.h>
#include <openssl/ssl.h>
#include <openssl/pkcs12.h>
#include <openssl/err.h>
#ifndef _WIN32
#include <arpa/inet.h>
#include <netinet/tcp.h>
#include <unistd.h>
#endif
#include <array>
#include <chrono>
#include <charconv>
#include <iostream>
#include <ctime>
#include <memory>
#include <system_error>

namespace fasrite {

string lower(string_view value) {
    string result(value);
    for (auto& c : result) if ('A' <= c && c <= 'Z') c += 'a' - 'A';
    return result;
}

string decode(string_view text,bool filter) {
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

static string log_target(string_view request) {
    string result;
    const auto append=[&](string_view text) {
        for (auto c:text) {
            if (c=='"' || c=='\\') result+='\\';
            result+=c;
        }
    };
    auto boundary=request.find('?');
    append(request.substr(0,boundary));
    while (boundary!=request.npos) {
        result+=request[boundary];
        request.remove_prefix(boundary+1);
        boundary=request.find('&');
        const auto field=request.substr(0,boundary);
        const auto equal=field.find('=');
        // Do not put a SAS signature in the access log.
        if (equal!=field.npos) {
            try {
                if (lower(decode(field.substr(0,equal)))=="sig") {
                    result+="sig=[redacted]";
                    continue;
                }
            } catch (const http_error&) {
                // A malformed key must not prevent logging an error response.
                result+="[invalid]=[redacted]";
                continue;
            }
        }
        append(field);
    }
    return result;
}

string_view http_request::get(string_view name) const {
    for (const auto& [key, value] : fields) {
        if (key.size()!=name.size()) continue;
        if (std::equal(key.begin(),key.end(),name.begin(),[](char a,char b) {
            return a==b || (a>='A' && a<='Z' && a+('a'-'A')==b);
        })) return value;
    }
    return {};
}

promise<void> response_writer::reply(int status, string_view body, string_view fields) const {
    if (complete && !body.empty() && status!=204 && status!=304) {
        co_await complete(status,body,fields);
        co_return;
    }
    co_await begin(status, body.size(), fields);
    if (!body.empty()) co_await write(body);
    co_return;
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
        case 503: return "Service Unavailable";
        default: return "Internal Server Error";
    }
}

#ifdef _WIN32
static void checked(int value) {
    if (value==SOCKET_ERROR) throw std::system_error(WSAGetLastError(),std::system_category());
}

static socket_id create_socket() {
    auto s=WSASocketW(AF_INET,SOCK_STREAM,IPPROTO_TCP,nullptr,0,WSA_FLAG_OVERLAPPED);
    if (s==INVALID_SOCKET) checked(SOCKET_ERROR);
    return s;
}
#else
static int checked(int value) {
    if (value < 0) throw std::system_error(errno, std::generic_category());
    return value;
}

// Retry only interrupted operations or a readiness race on nonblocking sockets.
// The caller owns the fd and buffers until the coroutine returns.
template<typename Operation>
static promise<int> ready(int fd,cardio::fd_event interest,Operation operation) {
    for (;;) {
        const int result=operation();
        if (result>=0) co_return result;
        if (errno==EINTR) continue;
        if (errno!=EAGAIN && errno!=EWOULDBLOCK) throw std::system_error(errno,std::generic_category());
        co_await cardio::from_fd(fd,interest);
    }
}

static int completed(cardio::io_uring_completion result) {
    if (result.result < 0) throw std::system_error(-result.result, std::generic_category());
    return result.result;
}
#endif

struct socket_handle {
    socket_id fd;
#ifdef _WIN32
    explicit socket_handle(socket_id value) : fd(value) {}
#endif
    io_engine* engine=nullptr;
    socket_handle(io_engine& io,socket_id value) : fd(value),engine(&io) {
        io.sockets.insert(fd);
    }
    socket_handle(const socket_handle&) = delete;
    socket_handle& operator=(const socket_handle&) = delete;
    ~socket_handle() {
        if (engine) engine->sockets.erase(fd);
#ifdef _WIN32
        if (fd!=INVALID_SOCKET) closesocket(fd);
#else
        ::close(fd);
#endif
    }
};

struct activity {
    socket_id fd;
    std::chrono::steady_clock::time_point last = std::chrono::steady_clock::now();
    bool idle = false;
    unsigned keep_seconds=5;
    uint64_t id=0;
};

// Keep an extra second beyond the advertised timeout while a client may still
// be assigning a reused connection. An active transfer has its own deadline.
static constexpr int64_t remaining_ms(bool idle,int64_t elapsed,int64_t seconds=5) {
    return (idle ? (seconds+1)*1000 : 60000)-elapsed;
}
static_assert(remaining_ms(true,4999)>0 && remaining_ms(true,5000)>0 &&
    remaining_ms(true,5999)>0 && remaining_ms(true,6000)==0 &&
    remaining_ms(false,6000)>0 && remaining_ms(false,60000)==0);

// Shutdown wakes the outstanding recv/send. The coroutine still owns its buffer
// and descriptor until the kernel completion arrives, even on timeout.
static promise<void> watch(std::weak_ptr<activity> weak,unsigned seconds,cardio::cancellation stop) {
    const auto interval=std::min<int64_t>(6000,(int64_t(seconds)+1)*1000);
    uint64_t delay=std::min<int64_t>(5000,interval);
    for (;;) {
        try { co_await cardio::promises::delay(delay,stop); }
        catch (const cardio::canceled_exception&) { co_return; }
        auto active = weak.lock();
        if (!active) co_return;
        const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - active->last).count();
        const auto remaining=remaining_ms(active->idle,elapsed,seconds);
        if (remaining<=0) {
            if (metrics::enabled && active->idle) metrics::idle(active->id,elapsed);
#ifdef _WIN32
            ::shutdown(active->fd, SD_BOTH);
#else
            ::shutdown(active->fd, SHUT_RDWR);
#endif
            co_return;
        }
        delay = std::min(interval,remaining);
    }
}

#ifdef _WIN32
// All listeners on this dispatcher share the Win32 wait set. Leave room for
// the dispatcher wakeup and metadata operations. Accepted sockets stay off
// the IOCP association list because their handles can be reused after close.
static thread_local cardio::primitives::semaphore client_slots(MAXIMUM_WAIT_OBJECTS-16);
static thread_local size_t waiting_clients=0;

// Only translate peer resets at the socket boundary. The same system error
// from a file operation must still reach the HTTP error handler.
static bool peer_reset(const std::system_error& error) {
    const auto code=error.code();
    return code.category()==std::system_category() &&
        (code.value()==ERROR_NETNAME_DELETED || code.value()==WSAECONNRESET);
}
#endif

class connection {
    io_engine& io;
    socket_handle socket;
    std::unique_ptr<SSL,decltype(&SSL_free)> tls{nullptr,SSL_free};
    bool oauth;
    bool logging=false,loose=false,path_style=false;
    std::ostream* debug=nullptr;
    string peer;
    bool sampling=false;
    std::shared_ptr<activity> active;
    static constexpr size_t header_limit=65536;
    static constexpr size_t initial_capacity=8*1024;
    size_t capacity=initial_capacity;
    string buffer=string(capacity,'\0');
    string_view decoded;
    // Large memory uploads retain whole pages. Fill successive unused ranges
    // without modifying any bytes already handed to a record.
    std::shared_ptr<string> page;
    size_t cursor=0;
    bool retaining=false;
    std::span<char> destination() {
        if (page) return std::span(*page).subspan(cursor,capacity);
        return std::span(buffer);
    }

    void accept_body(const char* text,size_t n) {
        if (!n) return;
        if (decoded.empty()) {
            decoded={text,n};
            return;
        }
        // Multiple noncontiguous data callbacks (chunked encoding).
        metrics::timer elapsed(metrics::copy);
        auto extra=body.empty()?decoded.size():0;
        if (metrics::enabled && decoded.size()+n>body.capacity()) ++metrics::allocations.calls;
        if (extra) body.assign(decoded);
        body.append(text,n);
        decoded=body;
        elapsed.finish(extra+n);
    }

    size_t take(string& target) {
        if (!available && !page && body.empty()) {
            auto start=decoded.data()-buffer.data();
            buffer.swap(target);
            if (metrics::enabled && buffer.capacity()<capacity) ++metrics::allocations.calls;
            buffer.resize(capacity);
            return start;
        }
        metrics::timer elapsed(metrics::copy);
        if (metrics::enabled && target.capacity()<decoded.size()) ++metrics::allocations.calls;
        target.assign(decoded);
        elapsed.finish(target.size());
        return 0;
    }

    std::shared_ptr<const string> retain() {
        // Partial socket reads (especially TLS and IOCP) still belong to the
        // same large upload. Don't allocate a new extent for every short read.
        retaining=!done && (page || decoded.size()>=capacity/2 || req.get("content-length").size()>=6);
        if (!page || !body.empty()) return {};
        return page;
    }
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
            from(p).accept_body(text,n);
            return 0;
        };
        callbacks.on_message_complete = [](llhttp_t* p) {
            from(p).done = true;
            return int(HPE_PAUSED);
        };
        return callbacks;
    }

    promise<int> receive_raw(std::span<char> bytes) {
        metrics::timer elapsed(metrics::receive);
#ifdef _WIN32
        // Client sockets can be closed and reused. Keep them off the port's
        // persistent association list and use a per-operation event instead.
        WSABUF buffer{static_cast<ULONG>(bytes.size()),bytes.data()};
        DWORD flags=0;
        int n=0;
        try {
            auto result=co_await cardio::win32::submit(reinterpret_cast<HANDLE>(socket.fd),
                [&](HANDLE,OVERLAPPED& op)->DWORD {
                    if (WSARecv(socket.fd,&buffer,1,nullptr,&flags,&op,nullptr)==0) return ERROR_SUCCESS;
                    return WSAGetLastError();
                });
            n=static_cast<int>(result.bytes_transferred);
        } catch (const std::system_error& error) {
            if (!peer_reset(error)) throw;
        }
#else
        const int n = co_await (io.ring ? io.ring->submit<int>([this,bytes](io_uring_sqe* sqe) {
            io_uring_prep_recv(sqe, socket.fd, bytes.data(), bytes.size(), 0);
        }, completed) : ready(socket.fd,cardio::fd_event::read,[this,bytes] {
            return ::recv(socket.fd,bytes.data(),bytes.size(),0);
        }));
#ifdef FASRITE_MEMCHECK
        // Only the bytes actually received by the kernel have been initialized.
        VALGRIND_MAKE_MEM_DEFINED_IF_ADDRESSABLE(bytes.data(),n);
#endif
#endif
        if (!n) throw std::system_error(ECONNRESET, std::generic_category());
        // Idle time between keep-alive requests is not a transfer stall.
        if (headers_done && !sampling) elapsed.finish(n);
        active->last = std::chrono::steady_clock::now();
        co_return n;
    }

    void sent(int n,size_t requested,const metrics::timer& elapsed) {
        if (!n) throw std::system_error(EPIPE,std::generic_category());
        active->last=std::chrono::steady_clock::now();
        if (sampling) return;
        elapsed.finish(n);
        if (metrics::enabled && size_t(n)<requested) {
            ++metrics::short_send.calls;
            metrics::short_send.bytes+=requested-n;
        }
    }

#ifndef _WIN32
    promise<void> send_many(std::span<const string_view> parts) {
        if (omit_body) co_return;
        std::array<iovec,response_writer::batch_size> vectors;
        msghdr msg{};
        msg.msg_iov=vectors.data();
        size_t remaining=0;
        for (auto part:parts) {
            if (part.empty()) continue;
            vectors.at(msg.msg_iovlen++)={const_cast<char*>(part.data()),part.size()};
            remaining+=part.size();
        }
        metrics::timer batch(metrics::gather);
        const auto total=remaining;
        while (remaining) {
            metrics::timer elapsed(metrics::transmit);
            auto n=co_await (io.ring ? io.ring->submit<int>([this,&msg](io_uring_sqe* sqe) {
                io_uring_prep_sendmsg(sqe,socket.fd,&msg,MSG_NOSIGNAL);
            },completed) : ready(socket.fd,cardio::fd_event::write,[this,&msg] {
                return ::sendmsg(socket.fd,&msg,MSG_NOSIGNAL);
            }));
            sent(n,remaining,elapsed);
            remaining-=n;
            // A short send may stop in the middle of any of the borrowed slices.
            while (n) {
                auto& first=*msg.msg_iov;
                auto used=std::min<size_t>(n,first.iov_len);
                first.iov_base=static_cast<char*>(first.iov_base)+used;
                first.iov_len-=used;
                n-=used;
                if (!first.iov_len) {
                    ++msg.msg_iov;
                    --msg.msg_iovlen;
                }
            }
        }
        if (!sampling) batch.finish(total);
        co_return;
    }
#endif

    promise<void> send_raw(string_view data) {
        while (!data.empty()) {
            metrics::timer elapsed(metrics::transmit);
            auto part = data.substr(0, 1024 * 1024);
#ifdef _WIN32
            WSABUF buffer{static_cast<ULONG>(part.size()),const_cast<char*>(part.data())};
            int n=0;
            try {
                auto result=co_await cardio::win32::submit(reinterpret_cast<HANDLE>(socket.fd),
                    [&](HANDLE,OVERLAPPED& op)->DWORD {
                        if (WSASend(socket.fd,&buffer,1,nullptr,0,&op,nullptr)==0) return ERROR_SUCCESS;
                        return WSAGetLastError();
                    });
                n=static_cast<int>(result.bytes_transferred);
            } catch (const std::system_error& error) {
                if (!peer_reset(error)) throw;
            }
#else
            int n = co_await (io.ring ? io.ring->submit<int>([this, part](io_uring_sqe* sqe) {
                io_uring_prep_send(sqe, socket.fd, part.data(), part.size(), MSG_NOSIGNAL);
            }, completed) : ready(socket.fd,cardio::fd_event::write,[this,part] {
                return ::send(socket.fd,part.data(),part.size(),MSG_NOSIGNAL);
            }));
#endif
            sent(n,part.size(),elapsed);
            data.remove_prefix(n);
        }
    }

    // The TLS engine owns only memory BIOs. All socket I/O stays on cardio.
    promise<void> exchange_tls(int error) {
        auto output=SSL_get_wbio(tls.get());
        std::array<char,16384> block;
        while (BIO_ctrl_pending(output)) {
            size_t n=0;
            if (!BIO_read_ex(output,block.data(),block.size(),&n) || !n)
                throw std::runtime_error("TLS output failed");
            co_await send_raw(string_view(block.data(),n));
        }
        if (error==SSL_ERROR_WANT_READ) {
            auto n=co_await receive_raw(block);
            size_t consumed=0;
            if (!BIO_write_ex(SSL_get_rbio(tls.get()),block.data(),n,&consumed) || consumed!=size_t(n))
                throw std::runtime_error("TLS input failed");
        } else if (error!=SSL_ERROR_NONE && error!=SSL_ERROR_WANT_WRITE)
            throw std::system_error(ECONNRESET,std::generic_category());
        co_return;
    }

    promise<void> receive() {
        // llhttp owns no bytes between calls. Grow only after the previous
        // window was consumed, leaving pipelined input in its original buffer.
        if (!active->idle && offset==capacity && capacity<header_limit)
            capacity=std::min(capacity*2,header_limit);
        if (headers_done && retaining) capacity=std::max(capacity,header_limit);
#ifndef _WIN32
        // Pay for a larger receive window only on sustained plain uploads.
        if (!tls && headers_done && (retaining || offset>=initial_capacity)) {
            capacity=128*1024;
        }
#endif
        if (!retaining && buffer.size()!=capacity) {
            if (metrics::enabled && buffer.capacity()<capacity) ++metrics::allocations.calls;
            buffer.resize(capacity);
        }
        if (retaining) {
            if (!page || cursor+offset+capacity>page->size()) {
                if (metrics::enabled) ++metrics::allocations.calls;
                page=std::make_shared<string>(4*capacity,'\0');
                cursor=0;
            } else cursor+=offset;
        } else page.reset();
        offset=0;
        retaining=false;
        auto bytes=destination();
        if (!tls) {
            available=co_await receive_raw(bytes);
            co_return;
        }
        do {
            ERR_clear_error();
            int result=SSL_read_ex(tls.get(),bytes.data(),bytes.size(),&available);
            int error=result==1?SSL_ERROR_NONE:SSL_get_error(tls.get(),result);
            co_await exchange_tls(error);
        } while (!available);
    }

    promise<void> send(string_view bytes) {
        if (!tls) {
            co_await send_raw(bytes);
            co_return;
        }
        while (!bytes.empty()) {
            size_t n=0;
            ERR_clear_error();
            int result=SSL_write_ex(tls.get(),bytes.data(),std::min<size_t>(65536,bytes.size()),&n);
            int error=result==1?SSL_ERROR_NONE:SSL_get_error(tls.get(),result);
            co_await exchange_tls(error);
            if (result==1) bytes.remove_prefix(n);
        }
    }

    size_t parse() {
        const auto start = destination().data() + offset;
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
        decoded={};
        while (!done) {
            // Resume even with zero bytes so llhttp can finish an empty message.
            parse();
            if (!decoded.empty() || done) break;
            co_await receive();
        }
        co_return decoded;
    }

    void log_request(int status,uint64_t bytes) const {
        const auto now=std::time(nullptr);
        std::tm time{};
#ifdef _WIN32
        gmtime_s(&time,&now);
#else
        gmtime_r(&now,&time);
#endif
        char stamp[48];
        std::strftime(stamp,sizeof(stamp),"%d/%b/%Y:%H:%M:%S +0000",&time);
        const auto target=log_target(req.target);
        auto write=[&](std::ostream& out) {
            out<<peer<<" - - ["<<stamp<<"] \""<<req.method<<' '<<target<<" HTTP/"
               <<unsigned(parser.http_major)<<'.'<<unsigned(parser.http_minor)<<"\" "<<status<<' '<<bytes<<std::endl;
        };
        if (logging) write(std::clog);
        if (debug && *debug) {
            write(*debug);
            if (!*debug) std::cerr<<"Cannot write --debug file\n";
        }
    }

    string header(int status, uint64_t size, string_view fields) {
        if (started) throw std::logic_error("Response already started");
        started = true;
        omit_body = req.method == "HEAD" || status == 204 || status == 304;
#ifdef _WIN32
        if (waiting_clients) keep=false;
#endif
        if (logging || debug) log_request(status,omit_body?0:size);
        keep = keep && done;
        string head = "HTTP/1.1 " + std::to_string(status) + " " + reason(status) + "\r\n";
        if (status != 204 && status != 304) head += "Content-Length: " + std::to_string(size) + "\r\n";
        head += fields;
        if (metrics::enabled) head+="X-Fasrite-Connection: "+std::to_string(active->id)+"\r\n";
        head += keep ? "Connection: keep-alive\r\nKeep-Alive: timeout="+std::to_string(active->keep_seconds)+"\r\n\r\n" : "Connection: close\r\n\r\n";
        return head;
    }

    promise<void> begin(int status,uint64_t size,string_view fields) {
        auto head=header(status,size,fields);
        co_await send(head);
    }

#ifndef _WIN32
    promise<void> complete(int status,string_view payload,string_view fields) {
        auto head=header(status,payload.size(),fields);
        const std::array<string_view,2> parts{head,payload};
        co_await send_many(parts);
    }
#endif

    promise<void> run(const handler& handle) {
        static const auto callbacks = settings();
        do {
            llhttp_init(&parser, HTTP_REQUEST, &callbacks);
            parser.data = this;
            req = {};
            req.encrypted=bool(tls);
            req.oauth=oauth;
            req.peer=peer;
            req.loose=loose;
            req.path_style=path_style;
            headers_done = done = keep = started = expect = false;
            size_t bytes = 0;
            while (!headers_done) {
                if (!available) co_await receive();
                active->idle=false;
                bytes += parse();
                if (bytes > header_limit) throw http_error{431, "RequestHeaderTooLarge"};
            }
            if (llhttp_get_upgrade(&parser)) throw http_error{400, "UnsupportedUpgrade"};
            if (auto field = req.get("expect"); !field.empty()) {
                if (lower(field) != "100-continue") throw http_error{417, "UnsupportedExpectation"};
                expect = true;
            }
            // Complete empty requests before authentication. An early error
            // response can then safely reuse the connection.
            if (auto length=req.get("content-length"); !expect &&
                (length.empty() || length=="0") && req.get("transfer-encoding").empty()) parse();
            body_reader in{[this] { return read_body(); },
                [this](string& target) { return take(target); },[this] { return retain(); }};
            response_writer out{
                [this](int status, uint64_t n, string_view fields) { return begin(status, n, fields); },
                [this](string_view data) { return send(omit_body ? string_view{} : data); }
            };
#ifndef _WIN32
            if (!tls && req.method!="HEAD") out.complete=[this](int status,string_view payload,string_view fields) {
                return complete(status,payload,fields);
            };
            if (!tls) out.gather=[this](std::span<const string_view> parts) { return send_many(parts); };
#endif
            sampling=metrics::enabled && req.method=="GET" && req.target=="/__fasrite/metrics";
            if (sampling) {
                co_await in.next();
                const auto report=metrics::sample();
                co_await out.reply(200,report,"Content-Type: application/json\r\n");
            } else co_await handle(req, in, out);
            if (keep && !available && capacity>initial_capacity) {
                // All handler I/O has drained. A retained page may still be
                // owned by a Blob, so only drop the connection's reference.
                decoded={};
                page.reset();
                retaining=false;
                offset=0;
                capacity=initial_capacity;
                if (buffer.size()>capacity) {
                    if (metrics::enabled) ++metrics::allocations.calls;
                    string(capacity,'\0').swap(buffer);
                }
            }
            active->idle=true;
            active->last=std::chrono::steady_clock::now();
        } while (keep);
    }

    connection(io_engine& queue, socket_id fd, SSL_CTX* context, bool basic)
        : io(queue), socket(queue,fd),
          oauth(basic), active(std::make_shared<activity>(activity{fd})) {
        static uint64_t next_id=0;
        if (metrics::enabled) active->id=++next_id;
        if (context) {
            tls.reset(SSL_new(context));
            if (!tls) throw std::runtime_error("TLS initialization failed");
            SSL_set0_rbio(tls.get(),BIO_new(BIO_s_mem()));
            SSL_set0_wbio(tls.get(),BIO_new(BIO_s_mem()));
            if (!SSL_get_rbio(tls.get()) || !SSL_get_wbio(tls.get())) throw std::bad_alloc();
            SSL_set_accept_state(tls.get());
        }
    }

public:
    static promise<void> serve(io_engine& io, socket_id fd, handler handle, SSL_CTX* context,const listener_options& options
#ifdef _WIN32
        , [[maybe_unused]] cardio::primitives::lock_handle slot
#endif
    ) {
        connection client(io,fd,context,options.oauth);
        sockaddr_in address{};
        socklen_t length=sizeof(address);
        char peer[INET_ADDRSTRLEN]{};
        if (getpeername(fd,reinterpret_cast<sockaddr*>(&address),&length)!=0 ||
            !inet_ntop(AF_INET,&address.sin_addr,peer,sizeof(peer))) co_return;
        client.peer=peer;
        client.logging=options.access_log;
        client.debug=options.debug;
        client.loose=options.loose;
        client.path_style=options.path_style;
        client.active->keep_seconds=options.keep_seconds;
        const auto stop=io.stopping.get_cancellation();
        cardio::fire_and_forget(watch(client.active,options.keep_seconds,stop));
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
#ifdef _WIN32
                // Winsock may reset the connection on close if a failed
                // upload still has unread bytes, hiding the HTTP error.
                // Drain a bounded number of windows after sending the reply.
                if (status==500 && client.headers_done && !client.expect &&
                    !client.req.get("content-length").empty()) {
                    client.active->idle=true;
                    for (int i=0;!client.done && i<8;++i) co_await client.read_body();
                }
#endif
            } catch (const http_error&) {
                // A malformed remainder cannot change an error already sent.
            } catch (const std::system_error&) {
                // The peer may have closed while the error was being sent.
            }
        }
        co_return;
    }
};

#ifdef FASRITE_DIAGNOSTICS
// The test parent closes its pipe after the last request. Wake accept without
// tearing down the dispatcher, so every outstanding operation can finish.
static promise<void> finish_listener(io_engine& io, socket_id fd) {
    std::array<std::byte,1> byte{};
    co_await io.read(STDIN_FILENO,byte);
    io.stopping.cancel();
    checked(::shutdown(fd, SHUT_RDWR));
    co_return;
}
#endif

static bool credentials(SSL_CTX* context,const listener_options& options) {
    if (options.password.empty())
        return SSL_CTX_use_certificate_chain_file(context,options.cert.c_str())==1 &&
            SSL_CTX_use_PrivateKey_file(context,options.key.c_str(),SSL_FILETYPE_PEM)==1;

    std::unique_ptr<BIO,decltype(&BIO_free)> file(BIO_new_file(options.cert.c_str(),"rb"),BIO_free);
    if (!file) return false;
    std::unique_ptr<PKCS12,decltype(&PKCS12_free)> bundle(d2i_PKCS12_bio(file.get(),nullptr),PKCS12_free);
    if (!bundle) return false;
    EVP_PKEY* key=nullptr;
    X509* cert=nullptr;
    STACK_OF(X509)* chain=nullptr;
    const int parsed=PKCS12_parse(bundle.get(),options.password.c_str(),&key,&cert,&chain);
    const bool loaded=parsed==1 && key && cert && SSL_CTX_use_cert_and_key(context,cert,key,chain,1)==1;
    EVP_PKEY_free(key);
    X509_free(cert);
    sk_X509_pop_free(chain,X509_free);
    return loaded;
}

promise<void> listen_http(io_engine& io, uint16_t port, handler handle, listener_options options) {
    std::unique_ptr<SSL_CTX,decltype(&SSL_CTX_free)> context(nullptr,SSL_CTX_free);
    if (!options.cert.empty()) {
        context.reset(SSL_CTX_new(TLS_server_method()));
        if (!context || !SSL_CTX_set_min_proto_version(context.get(),TLS1_2_VERSION) ||
            !credentials(context.get(),options) ||
            SSL_CTX_check_private_key(context.get())!=1)
            throw std::runtime_error("Unable to load --cert with the supplied --key or --pwd");
    }
    const int yes = 1;
#ifdef _WIN32
    socket_handle listener(create_socket());
    checked(setsockopt(listener.fd,SOL_SOCKET,SO_EXCLUSIVEADDRUSE,reinterpret_cast<const char*>(&yes),sizeof(yes)));
#else
    socket_handle listener(io,checked(::socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC | (io.ring?0:SOCK_NONBLOCK), 0)));
    checked(setsockopt(listener.fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes)));
    checked(setsockopt(listener.fd, IPPROTO_TCP, TCP_NODELAY, &yes, sizeof(yes)));
#endif
    sockaddr_in address{};
    address.sin_family = AF_INET;
    if (inet_pton(AF_INET,options.host.c_str(),&address.sin_addr)!=1)
        throw std::invalid_argument("Invalid IPv4 bind address");
    address.sin_port = htons(port);
    auto addr = reinterpret_cast<sockaddr*>(&address);
    socklen_t length = sizeof(address);
    auto report=[&](string_view state) {
        std::cout<<"Azurite "<<options.service<<" service is "<<state<<" at "
            <<(context?"https":"http")<<"://"<<options.host<<":"<<ntohs(address.sin_port)<<std::endl;
    };
    if (!options.service.empty()) report("starting");
    checked(::bind(listener.fd, addr, length));
    checked(::listen(listener.fd, SOMAXCONN));
    checked(::getsockname(listener.fd, addr, &length));
#ifdef FASRITE_DIAGNOSTICS
    const bool finite=std::getenv("FASRITE_STOP_ON_EOF")!=nullptr;
    if (finite) cardio::fire_and_forget(finish_listener(io,listener.fd));
#elif !defined(_WIN32)
    constexpr bool finite=false;
#endif
    if (!options.service.empty()) report("successfully listening");
    else std::cout << "Listening on " << options.host << ":" << ntohs(address.sin_port) << std::endl;
    for (;;) {
#ifdef _WIN32
        // Only the listener has a stable handle for the lifetime of the port.
        socket_handle client(create_socket());
        constexpr DWORD space=sizeof(sockaddr_in)+16;
        std::array<char,space*2> buffer{};
        const auto stop=io.stopping.get_cancellation();
        cardio::win32_iocp_completion event{};
        try {
            event=co_await cardio::iocps::submit(io.port,reinterpret_cast<HANDLE>(listener.fd),
                [&](HANDLE,OVERLAPPED& op)->DWORD {
                    DWORD received=0;
                    if (AcceptEx(listener.fd,client.fd,buffer.data(),0,space,space,&received,&op)) return ERROR_SUCCESS;
                    return WSAGetLastError();
                },stop);
        } catch (const cardio::canceled_exception&) { co_return; }
        if (stop.is_cancellation_requested()) co_return;
        if (event.error==ERROR_NETNAME_DELETED || event.error==WSAECONNRESET) continue;
        if (event.error) throw std::system_error(event.error,std::system_category());
        checked(setsockopt(client.fd,SOL_SOCKET,SO_UPDATE_ACCEPT_CONTEXT,reinterpret_cast<const char*>(&listener.fd),sizeof(listener.fd)));
        checked(setsockopt(client.fd,IPPROTO_TCP,TCP_NODELAY,reinterpret_cast<const char*>(&yes),sizeof(yes)));
        ++waiting_clients;
        auto pending=client_slots.acquire();
        auto slot=std::move(co_await pending);
        --waiting_clients;
        if (stop.is_cancellation_requested()) co_return;
        auto fd=std::exchange(client.fd,INVALID_SOCKET);
        cardio::fire_and_forget(connection::serve(io,fd,handle,context.get(),options,std::move(slot)));
#else
        int fd=-1;
        try {
            fd=co_await (io.ring ? io.ring->submit<int>([&listener](io_uring_sqe* sqe) {
                io_uring_prep_accept(sqe,listener.fd,nullptr,nullptr,SOCK_CLOEXEC);
            },completed) : ready(listener.fd,cardio::fd_event::read,[&listener] {
                return ::accept4(listener.fd,nullptr,nullptr,SOCK_CLOEXEC|SOCK_NONBLOCK);
            }));
        } catch (const std::system_error& error) {
            if (!io.stopping.get_cancellation().is_cancellation_requested() &&
                !(finite && error.code().value()==EINVAL)) throw;
        }
        if (fd<0 || io.stopping.get_cancellation().is_cancellation_requested()) {
            if (fd>=0) ::close(fd);
            // The completed promise still owns its arguments. Release the
            // route here to let the Queue expiration task drop its weak reference.
            handle={};
            co_return;
        }
        cardio::fire_and_forget(connection::serve(io, fd, handle,context.get(),options));
#endif
    }
}
} // namespace fasrite
