/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include "query.h"
#include <charconv>
#include <cmath>
#include <variant>

namespace fasrite {
string ordinal(string_view text) {
    string result;
    auto unit=[&](unsigned n) {
        for (int shift=12;shift>=0;shift-=4) result+="0123456789ABCDEF"[(n>>shift)&15];
    };
    while (!text.empty()) {
        unsigned c=static_cast<unsigned char>(text.front());
        text.remove_prefix(1);
        if (c>=128) {
            int count=c<0xc2?0:c<0xe0?1:c<0xf0?2:c<=0xf4?3:0;
            if (!count || text.size()<static_cast<size_t>(count)) throw http_error{400,"InvalidInput"};
            c&=(1U<<(6-count))-1;
            for (int i=0;i<count;++i) {
                unsigned b=static_cast<unsigned char>(text.front());
                if ((b&192)!=128) throw http_error{400,"InvalidInput"};
                c=c*64+(b&63);
                text.remove_prefix(1);
            }
            if ((count==2 && c<0x800) || (count==3 && c<0x10000) ||
                (c>=0xd800 && c<=0xdfff) || c>0x10ffff) throw http_error{400,"InvalidInput"};
        }
        if (c>0xffff) {
            c-=0x10000;
            unit(0xd800+(c>>10));
            c=0xdc00+(c&1023);
        }
        unit(c);
    }
    return result;
}

static string read_quoted(string_view& input,char quote) {
    if (!input.starts_with(quote)) throw http_error{400,"InvalidInput"};
    input.remove_prefix(1);
    string result;
    for (;;) {
        auto end=input.find(quote);
        if (end==string_view::npos) throw http_error{400,"InvalidInput"};
        result+=input.substr(0,end);
        input.remove_prefix(end+1);
        if (!input.starts_with(quote)) return result;
        input.remove_prefix(1);
        result+=quote;
    }
}

string quoted_value(string_view& input) {
    return read_quoted(input,'\'');
}

using value=std::variant<std::monostate,bool,int64_t,double,string>;
std::errc parse_int64(string_view input,int64_t& number) {
    if (input.starts_with('+')) {
        input.remove_prefix(1);
        if (input.starts_with('-')) return std::errc::invalid_argument;
    }
    auto last=input.data()+input.size();
    auto [end,ec]=std::from_chars(input.data(),last,number);
    return end==last?ec:std::errc::invalid_argument;
}

static value numeric_value(const string& input,bool real) {
    auto last=input.data()+input.size();
    if (real) {
        double n;
        auto [end,ec]=std::from_chars(input.data(),last,n);
        if (ec==std::errc{} && end==last && std::isfinite(n)) return n;
    } else {
        int64_t n;
        if (parse_int64(input,n)==std::errc{}) return n;
    }
    throw http_error{400,"InvalidInput"};
}

static string date_key(string date) {
    if (date.ends_with("+00:00")) date.resize(date.size()-6);
    if (date.ends_with('Z')) date.pop_back();
    if (date.size()==19) date+=".";
    if (date.size()<20 || date[4]!='-' || date[7]!='-' || date[10]!='T' || date[19]!='.') throw http_error{400,"InvalidInput"};
    date.resize(27,'0');
    return "d"+date;
}

static value property(const entity& row,const string& key) {
    auto it=row.find(key);
    if (it==row.end() || it->is_null()) return {};
    auto type=row.value(key+"@odata.type",string{});
    if (type=="Edm.Int64" && it->is_string()) return numeric_value(it->get<string>(),false);
    if (type=="Edm.Double" && it->is_string()) return numeric_value(it->get<string>(),true);
    if (type=="Edm.Binary" && it->is_string()) return "b"+unbase64(it->get<string>());
    if ((type=="Edm.DateTime" || key=="Timestamp") && it->is_string()) return date_key(it->get<string>());
    if (type=="Edm.Guid" && it->is_string()) return "g"+lower(it->get<string>());
    if ((type.empty() || type=="Edm.String") && it->is_string()) return "s"+ordinal(it->get_ref<const string&>());
    if ((type.empty() || type=="Edm.Boolean") && it->is_boolean()) return it->get<bool>();
    if ((type.empty() || type=="Edm.Int32" || type=="Edm.Int64") && it->is_number_integer())
        return it->get<int64_t>();
    if ((type.empty() || type=="Edm.Double") && it->is_number()) return it->get<double>();
    throw http_error{400,"InvalidInput"};
}

void validate_property(const entity& row,const string& key) {
    const auto& item=row.at(key);
    auto data=property(row,key);
    if (item.is_string()) {
        auto& text=item.get_ref<const string&>();
        if ((std::holds_alternative<string>(data) && std::get<string>(data).starts_with('s') && ordinal(text).size()>4*32768)
            || (row.value(key+"@odata.type",string{})=="Edm.Binary" && std::get<string>(data).size()>65537))
            throw http_error{400,"PropertyValueTooLarge"};
    }
}

static bool compare(const value& a,const string& op,const value& b) {
    int order;
    if (a.index()==0 || b.index()==0) return op=="eq" && a.index()==b.index();
    if ((a.index()==2 || a.index()==3) && (b.index()==2 || b.index()==3)) {
        auto number=[](const value& x)->long double {
            if (auto p=std::get_if<int64_t>(&x)) return *p;
            return std::get<double>(x);
        };
        auto x=number(a),y=number(b);
        order=(x>y)-(x<y);
    } else if (a.index()==b.index()) order=(a>b)-(a<b);
    else return false;
    if (op=="eq") return order==0;
    if (op=="ne") return order!=0;
    if (op=="ge") return order>=0;
    if (op=="le") return order<=0;
    if (op=="gt") return order>0;
    return order<0;
}

// Bound expansion of alternating AND/OR expressions. An unrestricted
// window is always safe because the full expression is evaluated below.
static std::vector<key_window> intersect(const std::vector<key_window>& a,const std::vector<key_window>& b) {
    if (a.size()*b.size()>32) return {key_window{}};
    std::vector<key_window> result;
    for (auto& x:a) for (auto& y:b) {
        key_window w{std::max(x.first_partition,y.first_partition),std::min(x.end_partition,y.end_partition),
                     std::max(x.first_row,y.first_row),std::min(x.end_row,y.end_row)};
        if (w.first_partition<w.end_partition && w.first_row<w.end_row) result.push_back(std::move(w));
    }
    return result;
}

struct filter_token {
    string_view kind;
    string text;
};

static filter_token next_filter_token(string_view& input) {
    while (!input.empty() && std::isspace(static_cast<unsigned char>(input.front()))) input.remove_prefix(1);
    if (input.empty()) return {"end-of-query",{}};
    if (input.front()=='(' || input.front()==')') {
        char c=input.front();
        input.remove_prefix(1);
        return {c=='('?"open-paren":"close-paren",string(1,c)};
    }
    if (input.front()=='\'' || input.front()=='"') return {"string",read_quoted(input,input.front())};
    auto end=input.find_first_of(" \t\r\n()'\"");
    string word(input.substr(0,end));
    if (word.empty()) throw http_error{400,"InvalidInput"};
    input.remove_prefix(word.size());
    if (word=="and" || word=="or") return {"logic-operator",word};
    if (word=="not") return {"unary-operator",word};
    if (word=="lt" || word=="gt" || word=="le" || word=="ge" || word=="ne" || word=="eq")
        return {"comparison-operator",word};
    auto name=lower(word);
    if (name=="true" || name=="false") return {"bool",name};
    if (name=="null") return {"null",name};
    if (input.starts_with('\'') || input.starts_with('"')) {
        if (name=="x") name="binary";
        if (name=="binary" || name=="guid" || name=="datetime") return {"type-hint",name};
    }
    if (word.find_first_of("0123456789+-.")==0) return {"number",word};
    if (word.find_first_of("=<>!")!=string::npos) throw http_error{400,"InvalidInput"};
    return {"identifier",std::move(word)};
}

std::vector<string> filter_tokens(string_view input) {
    std::vector<string> result;
    do { result.emplace_back(next_filter_token(input).kind); } while (result.back()!="end-of-query");
    return result;
}

// The older storage model exposes strings without EDM annotations. Interpret
// those values using the literal type in a comparison, never the field name.
static value comparable_property(const entity& row,const string& key,const value& rhs) {
    const auto hint=std::get_if<string>(&rhs);
    if (hint && !hint->empty() && (*hint)[0]!='s' && !row.contains(key+"@odata.type")) {
        auto it=row.find(key);
        if (it!=row.end() && it->is_string()) {
            const auto& s=it->get_ref<const string&>();
            try {
                switch (hint->front()) {
                    case 'b': return "b"+unbase64(s);
                    case 'g':
                        if (s.empty()) return {};
                        return "g"+lower(s.size()==36?s:unbase64(s));
                    case 'd': return date_key(s);
                }
            } catch (const http_error&) {return {};}
        }
    }
    return property(row,key);
}

class filter_parser {
    string_view rest;
    filter_token current;
    int count=0;
    // Only callers asking for a diagnostic tree pay for its construction.
    string* tree;
    filter_token take() {
        auto t=std::move(current);
        current=next_filter_token(rest);
        return t;
    }
    bool eat(string_view kind,string_view text={}) {
        if (current.kind!=kind || (!text.empty() && current.text!=text)) return false;
        take();
        return true;
    }
    value literal() {
        auto [kind,word]=take();
        if (kind=="string") {
            if (tree) {
                *tree='"';
                for (char c:word) {
                    if (c=='"' || c=='\\') *tree+='\\';
                    *tree+=c;
                }
                *tree+='"';
            }
            return "s"+ordinal(word);
        }
        if (tree) *tree=word;
        if (kind=="bool") return word=="true";
        if (kind=="null") return {};
        if (kind=="number") {
            if (word.ends_with('L') || word.ends_with('l')) {
                word.pop_back();
                if (tree) *tree="(BigNumber "+word+")";
            }
            return numeric_value(word,word.find_first_of(".eE")!=string::npos);
        }
        if (kind!="type-hint" || current.kind!="string") throw http_error{400,"InvalidInput"};
        auto text=take().text;
        if (tree) *tree="("+word+" "+text+")";
        if (word=="datetime") return date_key(text);
        if (word=="guid") return "g"+lower(text);
        if (text.size()%2) throw http_error{400,"InvalidInput"};
        string data="b";
        for (size_t i=0;i<text.size();i+=2) {
            unsigned byte{};
            auto p=text.data()+i;
            auto [end,ec]=std::from_chars(p,p+2,byte,16);
            if (ec!=std::errc{} || end!=p+2) throw http_error{400,"InvalidInput"};
            data+=static_cast<char>(byte);
        }
        return data;
    }
    void combine(const string& op,const string& left) {
        if (tree) *tree="("+op+" "+left+" "+*tree+")";
    }
    predicate term() {
        if (++count>128) throw http_error{400,"InvalidInput"};
        if (eat("open-paren")) {
            auto expr=expression();
            if (!eat("close-paren")) throw http_error{400,"InvalidInput"};
            return expr;
        }
        if (eat("unary-operator")) {
            auto p=term();
            if (tree) *tree="(not "+*tree+")";
            return {[test=std::move(p.matches)](const entity& e){return !test(e);},{key_window{}},p.constant};
        }
        bool reversed=current.kind!="identifier";
        value rhs;
        string key;
        if (reversed) {
            rhs=literal();
            if (current.kind!="comparison-operator" && std::holds_alternative<bool>(rhs))
                return {[b=std::get<bool>(rhs)](const entity&){return b;},{key_window{}},true};
        } else {
            key=take().text;
            if (tree) *tree="(id "+key+")";
        }
        if (current.kind!="comparison-operator") throw http_error{400,"InvalidInput"};
        auto op=take().text;
        auto left=tree?std::move(*tree):string{};
        if (!reversed) rhs=literal();
        else if (current.kind=="identifier") {
            key=take().text;
            if (tree) *tree="(id "+key+")";
        } else {
            auto other=literal();
            combine(op,left);
            return {[b=compare(rhs,op,other)](const entity&){return b;},{key_window{}},true};
        }
        combine(op,left);
        if (reversed && (op[0]=='g' || op[0]=='l')) op[0]=op[0]=='g'?'l':'g';
        key_window w;
        if (auto s=std::get_if<string>(&rhs);s && s->starts_with('s') && (key=="PartitionKey" || key=="RowKey")) {
            const bool pk=key=="PartitionKey";
            auto& lo=pk?w.first_partition:w.first_row;
            auto& hi=pk?w.end_partition:w.end_row;
            auto at=s->substr(1),after=at;
            if (pk) at+='/';
            // '/' precedes every hex digit, so '0' skips only this exact
            // partition, not longer keys sharing the same ordinal prefix.
            after+=pk?'0':'\0';
            if (op=="eq" || op=="ge") lo=at;
            if (op=="eq" || op=="le") hi=after;
            if (op=="lt") hi=at;
            if (op=="gt") lo=after;
        }
        return {[key,op,rhs](const entity& e){return compare(comparable_property(e,key,rhs),op,rhs);},{std::move(w)}};
    }
    predicate expression(bool conjunction=false) {
        auto result=term();
        while (eat("logic-operator","and")) {
            auto left=tree?std::move(*tree):string{};
            auto next=expression(true);
            result.constant=result.constant && next.constant;
            combine("and",left);
            result.windows=intersect(result.windows,next.windows);
            result.matches=[a=std::move(result.matches),b=std::move(next.matches)](const entity& e){return a(e)&&b(e);};
        }
        while (!conjunction && eat("logic-operator","or")) {
            auto left=tree?std::move(*tree):string{};
            auto next=expression(true);
            result.constant=result.constant && next.constant;
            combine("or",left);
            if (result.windows.size()+next.windows.size()>32) result.windows={key_window{}};
            else result.windows.insert(result.windows.end(),next.windows.begin(),next.windows.end());
            result.matches=[a=std::move(result.matches),b=std::move(next.matches)](const entity& e){return a(e)||b(e);};
        }
        return result;
    }
public:
    filter_parser(string_view text,string* trace):rest(text),current(next_filter_token(rest)),tree(trace) {}
    predicate parse() {
        if (current.kind=="end-of-query") return {[](const entity&){return true;}};
        auto result=expression();
        if (current.kind!="end-of-query") throw http_error{400,"InvalidInput"};
        return result;
    }
};

predicate compile_filter(string_view filter,string* tree) {
    return filter_parser(filter,tree).parse();
}
} // namespace fasrite
