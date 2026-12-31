/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include "cli.h"
#include "azure.h"
#include "metrics.h"
#include "version.h"
#include <charconv>
#include <iostream>
#include <cmath>
#ifndef _WIN32
#include <unistd.h>
#include <arpa/inet.h>
#endif

namespace fasrite {
static constexpr char version_banner[] =
    "fasrite " FASRITE_VERSION " (based on Azurite " AZURITE_VERSION ", " AZURITE_REVISION ")";

static void usage() {
    std::cout<<version_banner<<R"(

Usage: fasrite [options]
Azurite-compatible options
  -h, --help, help                 Show this help
  -v, --version, version           Show the fasrite version and Azurite source revision
  -l, --location DIR               Persistent workspace (current directory)
      --inMemoryPersistence        Volatile data, incompatible with --location
      --extentMemoryLimit MB       Blob and Queue payloads in memory (half of RAM)
  -s, --silent                     Suppress access logs (enabled by default)
  -d, --debug FILE                 Append diagnostic logs even with --silent
      --blobHost IPv4              Blob address (127.0.0.1, also accepts localhost)
      --queueHost IPv4             Queue address (127.0.0.1)
      --tableHost IPv4             Table address (127.0.0.1)
      --blobKeepAliveTimeout SEC   Blob idle timeout (5, zero uses default)
      --queueKeepAliveTimeout SEC  Queue idle timeout (5)
      --tableKeepAliveTimeout SEC  Table idle timeout (5)
      --blobPort N                 Blob port (10000), 0 assigns a free port
      --queuePort N                Queue port (10001)
      --tablePort N                Table port (10002)
      --accountConfigFilePath LIST [ACCOUNT:]FILE entries, separated by commas
      --accountConfigAsJson LIST   [ACCOUNT:]JSON instead of config files
  -L, --loose                      Allow unsupported Blob headers and Append Blob creation bodies
      --disableProductStyleUrl     Always take the account from the path
      --disableTelemetry           Accepted for compatibility
      --skipApiVersionCheck        Accept newer API versions
      --cert PEM --key PEM         Serve HTTPS with a PEM certificate and key
      --cert PFX --pwd PASSWORD    Serve HTTPS with a PKCS#12 archive
      --oauth basic                Enable basic OAuth checks over HTTPS

fasrite extensions
      --service all|blob|queue|table  Select services (default all)
      --port N                     Single listener (Blob by default) or base
                                   port with --service all, excludes service ports
      --accountStorePath FILE      Override account state in file mode
      --accessLog                  Enable access logs, excludes --silent
      --versioning                 Enable Blob versions without account config
      --buffers 1|2|4|8            Transfer buffer count (2)
      --durability periodic|group|strict  File persistence policy (periodic)
                                   periodic returns success before disk sync.
                                   Save changes every 5 seconds and
                                   on normal shutdown. A crash can lose updates
                                   since the last completed save.
                                   group syncs queued writes together before success.
                                   strict syncs each request before success.
      --metrics                    Expose diagnostics
      --echo                       Run the HTTP benchmark listener
)";
#ifndef _WIN32
    std::cout<<"      --hash-workers 0|1|2|4|8     Linux hash workers ("<<command_line{}.hash_workers<<")\n";
#endif
}

static unsigned number(string_view option,string_view text,unsigned max) {
    unsigned n{};
    auto end=text.data()+text.size();
    auto parsed=std::from_chars(text.data(),end,n);
    if (parsed.ec!=std::errc{} || parsed.ptr!=end || n>max)
        throw std::invalid_argument("Invalid number for "+string(option));
    return n;
}

static uint64_t default_limit() {
#ifdef _WIN32
    MEMORYSTATUSEX status{};
    status.dwLength=sizeof(status);
    if (GlobalMemoryStatusEx(&status)) return status.ullTotalPhys/2;
#else
    const auto pages=sysconf(_SC_PHYS_PAGES), size=sysconf(_SC_PAGESIZE);
    if (pages>0 && size>0) return uint64_t(pages)*size/2;
#endif
    throw std::runtime_error("Cannot determine physical memory, specify --extentMemoryLimit");
}

bool command_line::parse(int argc,char** argv) {
    bool limit_set=false;
    const string names[]={"blob","queue","table"};
    bool configured[3]{};
    for (int i=1;i<argc;++i) {
        const string_view arg=argv[i];
        const auto equal=arg.find('=');
        auto option=arg.substr(0,equal);
        if (option=="-h" || option=="help") option="--help";
        if (option=="-v" || option=="version") option="--version";
        if (option=="-d") option="--debug";
        if (option=="-s") option="--silent";
        if (option=="-L") option="--loose";
        if (option=="-l") option="--location";
        bool consumed=false;
        auto value=[&]() {
            consumed=true;
            string_view text;
            if (equal!=arg.npos) text=arg.substr(equal+1);
            else if (i+1<argc && !string_view(argv[i+1]).starts_with('-')) text=argv[++i];
            if (text.empty()) throw std::invalid_argument("Missing value for "+string(option));
            return text;
        };
        bool matched=false;
        for (size_t j=0;j<3;++j) {
            const auto prefix="--"+names[j];
            if (option==prefix+"Port") {
                ports[j]=number(option,value(),65535);
                per_service=true;
            } else if (option==prefix+"Host") {
                hosts[j]=value();
                if (lower(hosts[j])=="localhost") hosts[j]="127.0.0.1";
                in_addr address{};
                if (inet_pton(AF_INET,hosts[j].c_str(),&address)!=1)
                    throw std::invalid_argument("Invalid IPv4 address for "+string(option));
            } else if (option==prefix+"KeepAliveTimeout") {
                const auto seconds=number(option,value(),2147483);
                timeouts[j]=seconds?seconds:5;
            } else continue;
            configured[j]=matched=true;
            break;
        }
        if (matched) continue;
        if (option=="--help" && equal==arg.npos) {
            usage();
            return false;
        } else if (option=="--version" && equal==arg.npos) {
            std::cout<<version_banner<<std::endl;
            return false;
        } else if (option=="--accessLog") options.access_log=true;
        else if (option=="--silent") silent=true;
        else if (option=="--loose") options.loose=true;
        else if (option=="--disableProductStyleUrl") options.path_style=true;
        else if (option=="--pwd") options.password=value();
        else if (option=="--inMemoryPersistence") memory=true;
        else if (option=="--extentMemoryLimit") {
            const auto text=value();
            double mb{};
            const auto end=text.data()+text.size();
            auto parsed=std::from_chars(text.data(),end,mb);
            const auto bytes=std::round(mb*1048576);
            if (parsed.ec!=std::errc{} || parsed.ptr!=end || !std::isfinite(bytes) ||
                mb<0 || bytes>9007199254740991.0)
                throw std::invalid_argument("Invalid --extentMemoryLimit");
            extent_limit=static_cast<uint64_t>(bytes);
            limit_set=true;
        }
        else if (option=="--disableTelemetry") { /* No telemetry is sent. */ }
        else if (option=="--echo") benchmark=true;
        else if (option=="--metrics") metrics::enabled=true;
#ifndef _WIN32
        else if (option=="--hash-workers") {
            hash_workers=number(option,value(),8);
            if (hash_workers && (hash_workers&(hash_workers-1))) throw std::invalid_argument("Invalid --hash-workers count");
        }
#endif
        else if (option=="--buffers") {
            buffers=number(option,value(),8);
            if (!buffers || (buffers&(buffers-1))) throw std::invalid_argument("Invalid --buffers count");
        } else if (option=="--durability") {
            const auto policy=value();
            if (policy=="periodic") persistence=durability::periodic;
            else if (policy=="group") persistence=durability::group;
            else if (policy=="strict") persistence=durability::strict;
            else throw std::invalid_argument("Invalid --durability policy");
        } else if (option=="--versioning") versioning=true;
        else if (option=="--accountConfigFilePath") config=value();
        else if (option=="--accountStorePath") account_path=value();
        else if (option=="--debug") debug=value();
        else if (option=="--accountConfigAsJson") documents=value();
        else if (option=="--skipApiVersionCheck") skip_check=true;
        else if (option=="--service") service=value();
        else if (option=="--cert") options.cert=value();
        else if (option=="--key") options.key=value();
        else if (option=="--oauth") options.oauth=startup_oauth(value());
        else if (option=="--location") location=value();
        else if (option=="--port") {
            specified_port=true;
            port=number(option,value(),65535);
        } else throw std::invalid_argument(option.starts_with("--") ?
            "Unknown option "+string(option) : "Unexpected argument, see --help");
        if (!consumed && equal!=arg.npos) throw std::invalid_argument("Unexpected value for "+string(option));
    }
    if (per_service && specified_port) throw std::invalid_argument("--port conflicts with service ports");
    if (service.empty()) service=specified_port || benchmark?"blob":"all";
    if (service!="all" && service!="blob" && service!="queue" && service!="table")
        throw std::invalid_argument("Invalid --service name");
    for (size_t i=0;i<3;++i)
        if (configured[i] && service!="all" && service!=names[i])
            throw std::invalid_argument("--"+names[i]+" options conflict with --service");
    if (!specified_port && !benchmark) per_service=true;
    if (service=="all" && per_service) {
        for (size_t i=0;i<3;++i) for (size_t j=0;j<i;++j)
            if (ports[i] && ports[i]==ports[j] && (hosts[i]==hosts[j] || hosts[i]=="0.0.0.0" || hosts[j]=="0.0.0.0"))
                throw std::invalid_argument("Conflicting --"+names[i]+"Port and --"+names[j]+"Port");
    }
    if (service=="all" && port>65533) throw std::invalid_argument("Insufficient --port range");
    if (benchmark && service!="blob") throw std::invalid_argument("--echo requires a single Blob listener");
    if (versioning && (!config.empty() || !documents.empty()))
        throw std::invalid_argument("--versioning conflicts with account configuration");
    if (!config.empty() && !documents.empty())
        throw std::invalid_argument("--accountConfigFilePath conflicts with --accountConfigAsJson");
    if (memory && (!location.empty() || !account_path.empty()))
        throw std::invalid_argument("--inMemoryPersistence conflicts with --location or --accountStorePath");
    if (silent && options.access_log) throw std::invalid_argument("--silent conflicts with --accessLog");
    if ((!options.key.empty() && !options.password.empty()) ||
        options.cert.empty()!=(options.key.empty() && options.password.empty()) ||
        (options.oauth && options.cert.empty()))
        throw std::invalid_argument("TLS requires --cert with either --key or --pwd. --oauth requires TLS.");
    if (limit_set && !memory) throw std::invalid_argument("--extentMemoryLimit requires --inMemoryPersistence");
    if (memory && !limit_set) extent_limit=default_limit();
    if (!memory && location.empty()) location=".";
    options.access_log=!silent;
    const auto* env=std::getenv("AZURITE_SKIP_API_VERSION_CHECK");
    skip_check=skip_version_check(skip_check,env?env:"");
    return true;
}
} // namespace fasrite
