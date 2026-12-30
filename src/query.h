/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#pragma once
#include "azure.h"
#include <nlohmann/json.hpp>

namespace fasrite {
using entity=nlohmann::json;

/// Encode an OData string for ordinal comparison in UTF-16 code unit order.
/// @param text UTF-8 sequence.
/// @return Sortable key.
string ordinal(string_view text);

/// Parse one single-quoted OData string and consume doubled apostrophes.
/// @param input Remaining expression.
/// @return Decoded literal.
string quoted_value(string_view& input);

/// Half-open intervals on the two components of an encoded Table key.
/// Hexadecimal digits sort before G. The partition component includes '/'.
struct key_window {
    string first_partition{}, end_partition="G"; ///< Partition bounds including separator.
    string first_row{}, end_row="G"; ///< Row bounds within each matching partition.
};

/// A compiled OData expression and its optional primary index constraint.
struct predicate {
    std::function<bool(const entity&)> matches; ///< Expression evaluator.
    std::vector<key_window> windows{key_window{}}; ///< Union of conservative search ranges.
    bool constant=false; ///< Non-empty expression with no property references.
};

/// Compile the supported logical expressions and typed comparisons.
/// @param filter OData filter query.
/// @param tree Optional destination for the canonical expression tree.
/// @return Executable predicate.
predicate compile_filter(string_view filter,string* tree=nullptr);

/// Tokenize an OData expression using the production lexer.
/// @param input Complete expression.
/// @return Ordered token kinds including the end marker.
std::vector<string> filter_tokens(string_view input);

/// Parse an Edm.Int64 without losing precision through a floating point value.
/// @param input Signed decimal text.
/// @param number Parsed result on success.
/// @return Invalid syntax or a range error, or zero on success.
std::errc parse_int64(string_view input,int64_t& number);

/// Validate a typed property before storing its JSON and type annotation.
/// @param row Input entity.
/// @param key Property name.
void validate_property(const entity& row,const string& key);
} // namespace fasrite
