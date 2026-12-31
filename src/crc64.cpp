/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include "storage.h"
#include <array>
#include <bit>
#include <cstring>

#if defined(__x86_64__) && defined(__GNUC__)
#include <wmmintrin.h>
#endif

namespace fasrite {
static uint64_t update_table(string_view input,uint64_t crc) {
    static constexpr auto tables=[] {
        std::array<std::array<uint64_t,256>,8> t{};
        for (uint64_t i=0;i<256;++i) {
            auto v=i;
            for (auto& table:t) {
                for (int bit=0;bit<8;++bit) v=(v>>1)^((v&1)?0x9a6c9329ac4bc9b5ULL:0);
                table[i]=v;
            }
        }
        return t;
    }();
    if constexpr (std::endian::native==std::endian::little) {
        while (input.size()>=8) {
            // Accept unaligned fragments. Each slice includes the zero bytes
            // following it in this word, so all eight lookups are independent.
            uint64_t word;
            std::memcpy(&word,input.data(),sizeof(word));
            word^=crc;
            crc=tables[7][word&255]^tables[6][(word>>8)&255]^tables[5][(word>>16)&255]^
                tables[4][(word>>24)&255]^tables[3][(word>>32)&255]^tables[2][(word>>40)&255]^
                tables[1][(word>>48)&255]^tables[0][word>>56];
            input.remove_prefix(8);
        }
    }
    for (unsigned char c:input) crc=tables[0][(crc^c)&255]^(crc>>8);
    return crc;
}

#if defined(__x86_64__) && defined(__GNUC__)
// In the reflected representation the high bit is x^0. Advance it by
// the fold distance, compensating for the 63-bit shift of the product.
static constexpr uint64_t power(unsigned distance) {
    auto value=uint64_t{1}<<63;
    for (unsigned i=0;i<distance;++i)
        value=(value>>1)^((value&1)?0x9a6c9329ac4bc9b5ULL:0);
    return value;
}

__attribute__((target("pclmul,sse2")))
static __m128i fold(__m128i block,__m128i factors,__m128i next) {
    return _mm_xor_si128(next,_mm_xor_si128(_mm_clmulepi64_si128(block,factors,0x00),
        _mm_clmulepi64_si128(block,factors,0x11)));
}

__attribute__((target("pclmul,sse2")))
static uint64_t update_blocks(string_view input,uint64_t crc) {
    const auto stride=_mm_set_epi64x(power(511),power(575));
    const auto single=_mm_set_epi64x(power(127),power(191));
    __m128i lanes[4];
    std::memcpy(lanes,input.data(),64);
    lanes[0]=_mm_xor_si128(lanes[0],_mm_set_epi64x(0,crc));
    input.remove_prefix(64);
    while (input.size()>=64) {
        for (size_t i=0;i<4;++i) {
            __m128i next;
            std::memcpy(&next,input.data()+16*i,16);
            lanes[i]=fold(lanes[i],stride,next);
        }
        input.remove_prefix(64);
    }
    // Collapse four independent lanes in input order. Reuse the portable
    // reducer for the last 128 bits and the unaligned tail.
    for (size_t i=1;i<4;++i) lanes[0]=fold(lanes[0],single,lanes[i]);
    auto last=string_view(reinterpret_cast<const char*>(lanes),16);
    return update_table(input,update_table(last,0));
}
#endif

crc64_result inspect_crc64(string_view input,uint64_t previous,[[maybe_unused]] bool disable_simd) {
#if defined(__x86_64__) && defined(__GNUC__)
    static const bool supported=__builtin_cpu_supports("sse2") && __builtin_cpu_supports("pclmul");
    if (supported && !disable_simd && input.size()>=256)
        return {~update_blocks(input,~previous),true};
#endif
    return {~update_table(input,~previous),false};
}

uint64_t crc64(string_view input,uint64_t previous) {
    return inspect_crc64(input,previous,false).value;
}
} // namespace fasrite
