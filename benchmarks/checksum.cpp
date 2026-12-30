/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include "storage.h"
#include <openssl/evp.h>
#include <ctime>
#include <iostream>
#include <random>

using namespace fasrite;

// Slow bit-at-a-time oracle independent of the production lookup tables.
static uint64_t reference(string_view bytes) {
    auto v=UINT64_MAX;
    for (unsigned char c:bytes) {
        v^=c;
        for (int bit=0;bit<8;++bit) v=(v>>1)^((v&1)?0x9a6c9329ac4bc9b5ULL:0);
    }
    return ~v;
}

static bool check_path(string_view input,uint64_t expected,bool accelerated) {
    const auto automatic=inspect_crc64(input,0,false);
    const auto masked=inspect_crc64(input,0,true);
    const auto split=input.size()/2;
    const auto first=inspect_crc64(input.substr(0,split),0,true);
    const auto rest=inspect_crc64(input.substr(split),first.value,true);
    return automatic.value==expected && automatic.simd==(accelerated && input.size()>=256) &&
        !masked.simd && masked.value==expected && !first.simd && !rest.simd && rest.value==expected;
}

int main(int argc,char** argv) {
    std::mt19937_64 random(42);
    string buffer(65536,'\0');
    for (auto& c:buffer) c=static_cast<char>(random());
    const auto path=inspect_crc64(buffer,0,false);
    const bool accelerated=path.simd;
    std::cout<<"CRC64 runtime "<<(accelerated?"pclmul":"table")<<", masked table\n";
    if (argc>1 && string_view(argv[1])=="--expect-table" && accelerated) return 1;
    if (argc>1 && string_view(argv[1])=="--expect-pclmul" && !accelerated) return 1;
    if (crc64("123456789")!=0xae8b14860a799888ULL) return 1;
    for (size_t n=0;n<=buffer.size();n=n<128?n+1:n*2) {
        const auto input=string_view(buffer).substr(0,n);
        auto expected=reference(input);
        for (size_t j=0;j<=n;j+=n<128?1:n/16+1)
            if (crc64(input.substr(j),crc64(input.substr(0,j)))!=expected) return 1;
        if (crc64(input)!=expected || !check_path(input,expected,accelerated)) return 1;
    }
    for (size_t n=192;n<576;++n) {
        auto input=string_view(buffer).substr(n%17,n);
        auto expected=reference(input);
        if (!check_path(input,expected,accelerated)) return 1;
        for (size_t split:{0U,1U,15U,16U,63U,64U,127U,128U,191U})
            if (crc64(input.substr(split),crc64(input.substr(0,split)))!=expected) return 1;
    }
    if (argc>1) return 0;
    for (int mode:{1,2,3,4}) {
        uint64_t crc=0;
        unsigned char digest[EVP_MAX_MD_SIZE]{};
        std::unique_ptr<EVP_MD_CTX,decltype(&EVP_MD_CTX_free)> md(EVP_MD_CTX_new(),EVP_MD_CTX_free);
        if (!md || !EVP_DigestInit_ex2(md.get(),EVP_md5(),nullptr)) return 1;
        auto start=std::clock();
        constexpr int count=4096;
        for (int i=0;i<count;++i) {
            if ((mode&1) && !EVP_DigestUpdate(md.get(),buffer.data(),buffer.size())) return 1;
            if (mode&2) crc=crc64(buffer,crc);
            if (mode==4) crc=inspect_crc64(buffer,crc,true).value;
        }
        if (!EVP_DigestFinal_ex(md.get(),digest,nullptr)) return 1;
        auto duration=double(std::clock()-start)/CLOCKS_PER_SEC;
        const double bytes=count*buffer.size();
        std::cout<<(mode==1?"MD5":mode==2?"CRC64":mode==3?"both":"table")<<" ns/B "<<duration*1e9/bytes
                 <<" MiB/s "<<bytes/(1048576*duration)<<" check "<<(crc^digest[0])<<"\n";
    }
}
