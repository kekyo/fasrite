#include "conditions.h"
#include <iostream>
#include <nlohmann/json.hpp>

using namespace fasrite;
using json=nlohmann::json;

static std::optional<int64_t> seconds(const json& input,const char* name) {
    if (!input.contains(name)) return {};
    const auto ms=input.at(name).get<int64_t>();
    return ms/1000-(ms%1000<0);
}

static json invoke(const string& op,const json& args) {
    if (op=="headers") {
        auto result=json::object();
        for (auto name:{"ifMatch","ifNoneMatch"}) {
            auto tags=condition_tags(args.value(name,""));
            if (!tags.empty()) result[name]=tags;
        }
        for (auto name:{"ifModifiedSince","ifUnmodifiedSince"})
            if (auto date=seconds(args,name)) result[name]=*date*1000;
        if (args.contains("ifTags")) result["ifTags"]=args.at("ifTags");
        return result;
    }
    if (op=="resource") {
        auto r=resource_state(args.value("committed",false),args.value("etag",""),seconds(args,"lastModified").value_or(0));
        if (!r) return json{{"exist",false}};
        return json{{"exist",true},{"etag",r->tag},{"lastModified",r->modified*1000}};
    }
    if (op=="read" || op=="write") {
        const auto& h=args.at("headers");
        const auto& r=args.at("resource");
        conditions_spec spec{h.value("ifMatch",std::vector<string>{}),h.value("ifNoneMatch",std::vector<string>{}),
            seconds(h,"ifModifiedSince"),seconds(h,"ifUnmodifiedSince")};
        std::optional<condition_resource> target;
        if (r.at("exist")) target=condition_resource{r.at("etag").get<string>(),seconds(r,"lastModified").value()};
        validate_conditions(spec,target,op=="read");
        return nullptr;
    }
    throw std::runtime_error("Unknown native operation");
}

int main() {
    try {
        string line;
        while (std::getline(std::cin,line)) {
            auto request=json::parse(line);
            json reply={{"id",request.at("id")},{"op",request.at("op")}};
            try {
                reply["result"]=invoke(request.at("op").get<string>(),request.at("args"));
            } catch (const http_error& e) {
                reply["error"]={{"statusCode",e.status},{"storageErrorCode",e.code},
                    {"storageErrorMessage",condition_message(e.code)}};
            }
            std::cout<<reply.dump()<<std::endl;
        }
    } catch (const std::exception& e) {
        std::cerr<<e.what()<<std::endl;
        return 1;
    }
}
