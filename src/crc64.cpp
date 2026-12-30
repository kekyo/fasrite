#include "storage.h"
#include <array>
#include <bit>
#include <cstring>

namespace fasrite {
uint64_t crc64(string_view input,uint64_t previous) {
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
    uint64_t crc=~previous;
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
    return ~crc;
}
} // namespace fasrite
