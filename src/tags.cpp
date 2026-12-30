#include "tags.h"
#include "azure.h"
#include <libxml/parser.h>
#include <algorithm>

namespace fasrite {
static constexpr string_view prefix="@tag/";
static void replace_tags(record& row,const properties& tags) {
    if (tags.size()>10) throw http_error{400,"TagsTooLarge"};
    std::erase_if(row.fields,[](const auto& pair){return pair.first.starts_with(prefix);});
    for (const auto& [key,value]:tags) {
        if (key.empty() || key.size()>128 || value.size()>256) throw http_error{400,"InvalidTag"};
        row.fields[string(prefix)+key]=value;
    }
    row.fields["x-ms-tag-count"]=std::to_string(tags.size());
}

void set_tags(record& row,const string& body) {
    if (body.find("<!DOCTYPE")!=string::npos) throw http_error{400,"InvalidXmlDocument"};
    std::unique_ptr<xmlDoc,decltype(&xmlFreeDoc)> doc(
        xmlReadMemory(body.data(),body.size(),nullptr,"UTF-8",XML_PARSE_NONET|XML_PARSE_NOERROR|XML_PARSE_NOWARNING),
        xmlFreeDoc);
    auto root=doc?xmlDocGetRootElement(doc.get()):nullptr;
    if (!root || doc->intSubset || doc->extSubset || !xmlStrEqual(root->name,BAD_CAST "Tags"))
        throw http_error{400,"InvalidXmlDocument"};
    properties tags;
    for (auto group=root->children;group;group=group->next) {
        if (group->type!=XML_ELEMENT_NODE) continue;
        if (!xmlStrEqual(group->name,BAD_CAST "TagSet")) throw http_error{400,"InvalidXmlDocument"};
        for (auto tag=group->children;tag;tag=tag->next) {
            if (tag->type!=XML_ELEMENT_NODE) continue;
            string key,value;
            for (auto field=tag->children;field;field=field->next) {
                if (field->type!=XML_ELEMENT_NODE) continue;
                std::unique_ptr<xmlChar,xmlFreeFunc> text(xmlNodeGetContent(field),xmlFree);
                if (!text) throw http_error{400,"InvalidXmlDocument"};
                (xmlStrEqual(field->name,BAD_CAST "Key")?key:value)=reinterpret_cast<const char*>(text.get());
            }
            if (!tags.emplace(key,value).second) throw http_error{400,"InvalidTag"};
        }
    }
    replace_tags(row,tags);
}

void inline_tags(record& row,string_view value) {
    if (value.empty()) return;
    properties tags;
    while (!value.empty()) {
        auto end=value.find('&');
        auto part=value.substr(0,end);
        auto eq=part.find('=');
        if (eq==string_view::npos) throw http_error{400,"InvalidHeaderValue"};
        tags.emplace(decode(part.substr(0,eq)),decode(part.substr(eq+1)));
        if (end==string_view::npos) break;
        value.remove_prefix(end+1);
    }
    replace_tags(row,tags);
}

string tags_xml(const record& row) {
    string result="<Tags><TagSet>";
    for (auto& [key,value]:row.fields) {
        if (key.starts_with(prefix))
            result+="<Tag><Key>"+xml(key.substr(prefix.size()))+"</Key><Value>"+xml(value)+"</Value></Tag>";
    }
    return result+"</TagSet></Tags>";
}

bool tags_match(const record& row,string_view condition) {
    auto trim=[&] {
        while (!condition.empty() && std::isspace(static_cast<unsigned char>(condition.front())))
            condition.remove_prefix(1);
    };
    auto word=[&](char quote) {
        trim();
        bool quoted=condition.starts_with(quote);
        if (quoted) condition.remove_prefix(1);
        else if (quote=='\'') throw http_error{400,"InvalidHeaderValue"};
        auto end=quoted?condition.find(quote):condition.find_first_not_of("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_");
        if (end==string_view::npos || (!quoted && !end)) throw http_error{400,"InvalidHeaderValue"};
        auto part=condition.substr(0,end);
        condition.remove_prefix(end+quoted);
        trim();
        return part;
    };
    bool match=true;
    while (!condition.empty()) {
        auto name=word('"');
        auto split=condition.find_first_not_of("=<>");
        if (!split || split==string_view::npos) throw http_error{400,"InvalidHeaderValue"};
        auto op=condition.substr(0,split);
        condition.remove_prefix(split);
        auto expected=word('\'');
        auto pos=row.fields.find(string(prefix)+string(name));
        auto cmp=pos==row.fields.end()?0:string_view(pos->second).compare(expected);
        bool result;
        if (op=="=") result=cmp==0;
        else if (op=="<>") result=cmp!=0;
        else if (op==">") result=cmp>0;
        else if (op==">=") result=cmp>=0;
        else if (op=="<") result=cmp<0;
        else if (op=="<=") result=cmp<=0;
        else throw http_error{400,"InvalidHeaderValue"};
        match &= result && pos!=row.fields.end();
        if (condition.empty()) break;
        if (lower(condition.substr(0,3))!="and") throw http_error{400,"InvalidHeaderValue"};
        condition.remove_prefix(3);
        trim();
        if (condition.empty()) throw http_error{400,"InvalidHeaderValue"};
    }
    return match;
}
} // namespace fasrite
