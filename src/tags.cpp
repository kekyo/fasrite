/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include "tags.h"
#include "metrics.h"
#include "azure.h"
#include <libxml/parser.h>
#include <algorithm>
#include <charconv>
#include <set>

namespace fasrite {
static constexpr string_view prefix="@tag/";
static constexpr string_view alphabet="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 +-.:=_/";
static void replace_tags(record& row,const properties& tags) {
    if (tags.size()>10) throw http_error{400,"TagsTooLarge"};
    std::erase_if(row.fields,[](const auto& pair){return pair.first.starts_with(prefix);});
    for (const auto& [key,value]:tags) {
        if (key.empty() || key.size()>128 || value.size()>256) throw http_error{400,"InvalidTag"};
        if (key.find_first_not_of(alphabet)!=string::npos || value.find_first_not_of(alphabet)!=string::npos)
            throw http_error{400,"InvalidTag"};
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

struct comparison {
    string name,op,expected;
};

static std::vector<comparison> parse(string_view condition,bool search) {
    std::vector<comparison> terms;
    auto trim=[&] {
        while (!condition.empty() && std::isspace(static_cast<unsigned char>(condition.front())))
            condition.remove_prefix(1);
    };
    auto word=[&](char quote) {
        trim();
        bool quoted=condition.starts_with(quote);
        if (quoted) condition.remove_prefix(1);
        else if (quote=='\'') throw http_error{400,"InvalidHeaderValue"};
        auto end=quoted?condition.find(quote):condition.find_first_not_of("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_@");
        if (end==string_view::npos || (!quoted && !end)) throw http_error{400,"InvalidHeaderValue"};
        auto part=condition.substr(0,end);
        condition.remove_prefix(end+quoted);
        trim();
        return part;
    };
    while (!condition.empty()) {
        auto name=word('"');
        auto split=condition.find_first_not_of("=<>");
        if (!split || split==string_view::npos) throw http_error{400,"InvalidHeaderValue"};
        auto op=condition.substr(0,split);
        condition.remove_prefix(split);
        auto expected=word('\'');
        if (op!="=" && op!="<>" && op!="<" && op!=">" && op!="<=" && op!=">=")
            throw http_error{400,"InvalidHeaderValue"};
        if (search) {
            const auto position="Error parsing query at or near character position "+std::to_string(terms.size()+1)+": ";
            if (name.empty() || name.size()>128)
                throw http_error{400,"InvalidQueryParameterValue",position+"tag must be between 1 and 128 characters in length"};
            if (expected.size()>256)
                throw http_error{400,"InvalidQueryParameterValue",position+"tag value must be between 0 and 256 characters in length"};
            if (name.starts_with('@') && name!="@container")
                throw http_error{400,"InvalidQueryParameterValue",position+"unsupported parameter"};
            if ((name!="@container" && name.find_first_not_of(alphabet)!=string_view::npos) ||
                expected.find_first_not_of(alphabet)!=string_view::npos || op=="<>")
                throw http_error{400,"InvalidQueryParameterValue",position+"character not permitted in tag name or value"};
        } else if (name.empty() || name.find_first_not_of(alphabet)!=string_view::npos ||
                   expected.find_first_not_of(alphabet)!=string_view::npos) {
            throw http_error{400,"InvalidHeaderValue"};
        }
        // Each tag may have at most one lower and one upper bound.
        for (const auto& prior:terms) {
            if (prior.name!=name || prior.op=="<>" || op=="<>") continue;
            if (prior.op=="=" || op=="=" || prior.op.front()==op.front())
                throw http_error{400,search?"InvalidQueryParameterValue":"InvalidHeaderValue"};
        }
        terms.push_back({string(name),string(op),string(expected)});
        if (condition.empty()) break;
        if (lower(condition.substr(0,3))!="and") throw http_error{400,"InvalidHeaderValue"};
        condition.remove_prefix(3);
        trim();
        if (condition.empty()) throw http_error{400,"InvalidHeaderValue"};
    }
    return terms;
}

string describe_tags(string_view text,bool search) {
    static const properties names={{"=","eq"},{"<>","ne"},{">","gt"},{">=","gte"},{"<","lt"},{"<=","lte"}};
    string result;
    for (auto& [name,op,expected]:parse(text,search)) {
        string item="("+name+" "+names.at(op)+" \""+expected+"\")";
        result=result.empty()?item:"("+result+" and "+item+")";
    }
    return result;
}

static bool evaluate(const record& row,const std::vector<comparison>& terms,const string& container) {
    for (const auto& [name,op,expected]:terms) {
        auto pos=row.fields.find(string(prefix)+name);
        if (name!="@container" && pos==row.fields.end()) return false;
        auto cmp=(name=="@container"?container:pos->second).compare(expected);
        bool result;
        if (op=="=") result=cmp==0;
        else if (op=="<>") result=cmp!=0;
        else if (op==">") result=cmp>0;
        else if (op==">=") result=cmp>=0;
        else if (op=="<") result=cmp<0;
        else if (op=="<=") result=cmp<=0;
        else throw http_error{400,"InvalidHeaderValue"};
        if (!result) return false;
    }
    return true;
}

bool tags_match(const record& row,string_view condition) {
    return condition.empty() || evaluate(row,parse(condition,false),{});
}

void index_tags(storage& store,const string& key,const record& row,bool insert) {
    for (auto it=row.fields.lower_bound(prefix);it!=row.fields.end() && it->first.starts_with(prefix);++it) {
        auto term=std::pair(it->first.substr(prefix.size()),it->second);
        if (insert) store.tag_keys[term].insert(key);
        else if (auto pos=store.tag_keys.find(term);pos!=store.tag_keys.end()) {
            pos->second.erase(key);
            if (pos->second.empty()) store.tag_keys.erase(pos);
        }
        if (metrics::enabled) {
            ++metrics::tag_index.calls;
            metrics::tag_index.bytes+=key.size()+term.first.size()+term.second.size();
        }
    }
}

string find_tags(const storage& store,const string& container,const properties& query) {
    auto where=get(query,"where");
    if (where.empty()) return "<EnumerationResults><Where></Where><Blobs/></EnumerationResults>";
    std::vector<comparison> terms;
    try { terms=parse(where,true); }
    catch (const http_error& error) {
        if (!error.detail.empty()) throw;
        throw http_error{400,"InvalidQueryParameterValue","Error parsing query at or near character position 1."};
    }
    std::set<string> keys;
    for (auto& term:terms) if (term.name!="@container") keys.insert(term.name);
    if (keys.size()>10)
        throw http_error{400,"InvalidQueryParameterValue","Error parsing query: there can be at most 10 unique tags in a query."};
    if (keys.empty()) throw http_error{400,"InvalidQueryParameterValue"};
    auto max=get(query,"maxresults");
    unsigned limit=5000;
    if (!max.empty()) {
        auto [end,ec]=std::from_chars(max.data(),max.data()+max.size(),limit);
        if (ec!=std::errc{} || end!=max.data()+max.size() || !limit) throw http_error{400,"InvalidQueryParameterValue"};
        limit=std::min(limit,5000U);
    }
    string result="<EnumerationResults><Where>"+xml(where)+"</Where><Blobs>";
    auto root=container.empty()?string("b/"):"b/"+container+"/";
    string next,previous,marker=get(query,"marker");
    auto start=marker.empty()?root:unbase64(marker);
    if (!start.starts_with(root)) throw http_error{400,"InvalidQueryParameterValue"};
    const std::set<string>* candidates=nullptr;
    static const std::set<string> empty;
    for (const auto& t:terms) if (t.op=="=" && t.name!="@container") {
        auto found=store.tag_keys.find({t.name,t.expected});
        const auto& matches=found==store.tag_keys.end()?empty:found->second;
        if (!candidates || matches.size()<candidates->size()) candidates=&matches;
    }
    auto visit=[&](const string& key,const record& row) {
        if (metrics::enabled) ++metrics::tag_scan.calls;
        auto sep=key.find('/',2);
        auto name=key.substr(2,sep-2);
        if (!evaluate(row,terms,name)) return true;
        if (!limit--) {next=base64(previous);return false;}
        previous=key;
        record selected;
        for (auto& tag:keys) selected.fields[string(prefix)+tag]=row.fields.at(string(prefix)+tag);
        result+="<Blob><Name>"+xml(key.substr(sep+1))+"</Name><ContainerName>"+
            xml(name)+"</ContainerName>"+tags_xml(selected)+"</Blob>";
        return true;
    };
    if (candidates) {
        auto it=marker.empty()?candidates->lower_bound(start):candidates->upper_bound(start);
        for (;it!=candidates->end() && it->starts_with(root);++it)
            if (!visit(*it,store.rows.at(*it))) break;
    } else {
        auto it=marker.empty()?store.rows.lower_bound(start):store.rows.upper_bound(start);
        for (;it!=store.rows.end() && it->first.starts_with(root);++it)
            if (!visit(it->first,it->second)) break;
    }
    return result+"</Blobs><NextMarker>"+xml(next)+"</NextMarker></EnumerationResults>";
}
} // namespace fasrite
