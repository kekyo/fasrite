/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include "conditions.h"
#include <algorithm>

namespace fasrite {
string unquote_tag(string_view tag) {
    if (tag.size()>=2 && tag.front()=='"' && tag.back()=='"') tag=tag.substr(1,tag.size()-2);
    return string(tag);
}

std::vector<string> condition_tags(string_view field) {
    std::vector<string> tags;
    if (field.empty()) return tags;
    for (;;) {
        auto comma=field.find(',');
        tags.push_back(unquote_tag(field.substr(0,comma)));
        if (comma==string_view::npos) return tags;
        field.remove_prefix(comma+1);
    }
}

std::optional<condition_resource> resource_state(bool committed,string_view tag,int64_t seconds) {
    if (!committed) return {};
    return condition_resource{unquote_tag(tag),seconds};
}

string_view condition_message(string_view code) {
    if (code=="ConditionNotMet") return "The condition specified using HTTP conditional header(s) is not met.";
    if (code=="UnsatisfiableCondition") return "The request includes an unsatisfiable condition for this operation.";
    if (code=="MultipleConditionHeadersNotSupported") return "Multiple condition headers are not supported.";
    return {};
}

void validate_conditions(const conditions_spec& c,const std::optional<condition_resource>& r,bool read) {
    const bool match=!c.match.empty(), exclude=!c.exclude.empty();
    const bool wildcard=exclude && c.exclude.front()=="*";
    const http_error failed{412,"ConditionNotMet"};
    if (!read) {
        // Only If-Match + If-Unmodified-Since and the inverse pair can coexist.
        if (c.match.size()>1 || c.exclude.size()>1 || ((match || c.unmodified) && (exclude || c.modified)))
            throw http_error{400,"MultipleConditionHeadersNotSupported"};
        if (match) {
            if (!r || (c.match.front()!="*" && r->tag!=c.match.front())) throw failed;
        } else if (r && exclude) {
            if (!wildcard && r->tag==c.exclude.front()) throw failed;
        } else if (r && ((c.modified && *c.modified>=r->modified) || (c.unmodified && *c.unmodified<r->modified)))
            throw failed;
        return;
    }
    if (!r && match) throw failed;
    if (wildcard) throw http_error{400,"UnsatisfiableCondition"};
    if (!r) return;
    auto contains=[&](const auto& tags) {return std::find(tags.begin(),tags.end(),r->tag)!=tags.end();};
    if (match && c.match.front()!="*" && !contains(c.match)) throw failed;
    if (c.unmodified && *c.unmodified<r->modified) throw failed;
    // Either a different tag or a newer modification permits a fresh read.
    if ((exclude || c.modified) && (!exclude || contains(c.exclude)) && (!c.modified || *c.modified>=r->modified))
        throw http_error{304,"ConditionNotMet"};
}
} // namespace fasrite
