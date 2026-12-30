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

string quoted_value(string_view& input) {
    if (!input.starts_with('\'')) throw http_error{400,"InvalidInput"};
    input.remove_prefix(1);
    string result;
    for (;;) {
        auto end=input.find('\'');
        if (end==string_view::npos) throw http_error{400,"InvalidInput"};
        result+=input.substr(0,end);
        input.remove_prefix(end+1);
        if (!input.starts_with('\'')) return result;
        input.remove_prefix(1);
        result+='\'';
    }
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

class filter_parser {
    string_view input;
    int count=0;
    void space() {
        while (!input.empty() && (input.front()==' ' || input.front()=='\t')) input.remove_prefix(1);
    }
    bool consume(string_view text) {
        space();
        if (!input.starts_with(text)) return false;
        if (text.size()>1 && input.size()>text.size() && std::isalnum(static_cast<unsigned char>(input[text.size()]))) return false;
        input.remove_prefix(text.size());
        return true;
    }
    string token() {
        space();
        auto end=input.find_first_of(" \t()'");
        if (end==string_view::npos) end=input.size();
        if (!end) throw http_error{400,"InvalidInput"};
        string result(input.substr(0,end));
        input.remove_prefix(end);
        return result;
    }
    value literal() {
        space();
        if (input.starts_with('\'')) return "s"+ordinal(quoted_value(input));
        auto word=token();
        if (lower(word)=="true" || lower(word)=="false") return lower(word)=="true";
        if (word=="null") return {};
        if (word=="datetime") return date_key(quoted_value(input));
        if (word=="guid") return "g"+lower(quoted_value(input));
        if (word=="X" || word=="binary") {
            auto hex=quoted_value(input);
            if (hex.size()%2) throw http_error{400,"InvalidInput"};
            string data="b";
            for (size_t i=0;i<hex.size();i+=2) {
                unsigned byte;
                auto p=hex.data()+i;
                auto [end,ec]=std::from_chars(p,p+2,byte,16);
                if (ec!=std::errc{} || end!=p+2) throw http_error{400,"InvalidInput"};
                data+=static_cast<char>(byte);
            }
            return data;
        }
        if (word.ends_with('L') || word.ends_with('l')) word.pop_back();
        return numeric_value(word,word.find_first_of(".eE")!=string::npos);
    }
    predicate term() {
        if (++count>128) throw http_error{400,"InvalidInput"};
        if (consume("(")) {
            auto expr=disjunction();
            if (!consume(")")) throw http_error{400,"InvalidInput"};
            return expr;
        }
        if (consume("not")) {
            auto p=term();
            return {[test=std::move(p.matches)](const entity& e){return !test(e);},{}};
        }
        auto key=token();
        if (lower(key)=="true" || lower(key)=="false")
            return {[result=lower(key)=="true"](const entity&){return result;},{}};
        auto op=token();
        if (op!="lt" && op!="gt" && op!="le" && op!="ge" && op!="ne" && op!="eq") throw http_error{400,"InvalidInput"};
        auto rhs=literal();
        std::optional<string> pk;
        if (key=="PartitionKey" && op=="eq" && std::holds_alternative<string>(rhs) && std::get<string>(rhs).starts_with('s'))
            pk=std::get<string>(rhs).substr(1);
        std::optional<string> first;
        if (key=="RowKey" && (op=="eq" || op=="ge" || op=="gt") && std::holds_alternative<string>(rhs) && std::get<string>(rhs).starts_with('s'))
            first=std::get<string>(rhs).substr(1);
        return {[key,op,rhs](const entity& e){return compare(property(e,key),op,rhs);},pk,first};
    }
    predicate conjunction() {
        auto result=term();
        while (consume("and")) {
            auto next=term();
            if (next.partition) result.partition=next.partition;
            if (next.first_row) result.first_row=std::max(result.first_row,next.first_row);
            result.matches=[a=std::move(result.matches),b=std::move(next.matches)](const entity& e){return a(e)&&b(e);};
        }
        return result;
    }
    predicate disjunction() {
        auto result=conjunction();
        while (consume("or")) {
            auto next=conjunction();
            result.partition.reset();
            result.first_row.reset();
            result.matches=[a=std::move(result.matches),b=std::move(next.matches)](const entity& e){return a(e)||b(e);};
        }
        return result;
    }
public:
    explicit filter_parser(string_view text):input(text) {}
    predicate parse() {
        if (input.empty()) return {[](const entity&){return true;},{}};
        auto result=disjunction();
        space();
        if (!input.empty()) throw http_error{400,"InvalidInput"};
        return result;
    }
};

predicate compile_filter(string_view filter) {
    return filter_parser(filter).parse();
}
} // namespace fasrite
