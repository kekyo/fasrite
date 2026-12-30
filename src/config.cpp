/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include "azure.h"
#include <filesystem>
#include <nlohmann/json.hpp>

namespace fasrite {

bool skip_version_check(bool cli,string_view env) {
    return cli || env=="true";
}

bool startup_oauth(string_view level) {
    try { return basic_oauth(level); }
    catch (const std::invalid_argument& e) {
        throw std::invalid_argument(string("Must provide a valid value for parameter --oauth. ")+e.what());
    }
}

static string_view trimmed(string_view text) {
    const auto start=text.find_first_not_of(" \t\r\n");
    if (start==text.npos) return {};
    return text.substr(start,text.find_last_not_of(" \t\r\n")-start+1);
}

// Split only between complete JSON values. Leave syntax and type validation
// to the JSON parser, including for incomplete quotes or unmatched brackets.
static std::vector<string_view> entries(string_view text) {
    std::vector<string_view> result;
    size_t begin=0;
    bool quoted=false,escaped=false;
    int depth=0;
    for (size_t i=0;i<text.size();++i) {
        const char ch=text[i];
        if (escaped) escaped=false;
        else if (quoted && ch=='\\') escaped=true;
        else if (ch=='"') quoted=!quoted;
        else if (!quoted) {
            if (ch=='{' || ch=='[') ++depth;
            if (ch=='}' || ch==']') --depth;
            if (ch==',' && !depth) {
                auto item=trimmed(text.substr(begin,i-begin));
                if (!item.empty()) result.push_back(item);
                begin=i+1;
            }
        }
    }
    if (auto last=trimmed(text.substr(begin));!last.empty()) result.push_back(last);
    return result;
}

promise<account_options> parse_accounts(storage& store,string paths,string documents) {
    account_options settings;
    if (paths.empty() && documents.empty()) co_return settings;
    if (!paths.empty() && !documents.empty())
        throw std::invalid_argument("Specify either accountConfigFilePath or accountConfigAsJson, not both.");
    const bool file=!paths.empty();
    const auto items=entries(file?paths:documents);
    if (items.empty()) throw std::invalid_argument("Account configuration was specified but no valid accounts were found");
    for (auto item:items) {
        auto colon=item.find(':');
        string owner(default_account);
        const bool drive=colon==1 && item.size()>2 && (item[2]=='/' || item[2]=='\\');
        if (items.size()!=1 || !(file ? colon==item.npos || drive : item.starts_with('{'))) {
            if (colon==item.npos)
                throw std::invalid_argument("Invalid account configuration format. Expected 'accountName:value'");
            owner=lower(trimmed(item.substr(0,colon)));
            item=trimmed(item.substr(colon+1));
            if (owner.empty()) throw std::invalid_argument("Account name is missing in configuration entry");
            if (item.empty()) throw std::invalid_argument("Configuration value is missing for account '"+owner+"'");
        }
        string data(item);
        if (file) {
            settings.files.emplace(owner,data);
            try { data=co_await store.read_config(data); }
            catch (const std::exception&) {
                throw std::invalid_argument("Failed to read account configuration file for account '"+owner+"'");
            }
            if (data.empty() && !std::filesystem::exists(item))
                throw std::invalid_argument("Account configuration file not found for account '"+owner+"': "+string(item));
            if (trimmed(data).empty())
                throw std::invalid_argument("Account configuration file is empty for account '"+owner+"': "+string(item));
        }
        if (!settings.versions.emplace(owner,versioning_enabled(data,owner)).second)
            throw std::invalid_argument("Account configuration contains duplicate account '"+owner+"'");
    }
    co_return settings;
}
promise<account_flags> account_store::persisted(storage& reader) const {
    account_flags values;
    if (memory) co_return values;
    auto content=co_await reader.read_config(path);
    if (content.empty() && !std::filesystem::exists(path)) co_return values;
    auto doc=nlohmann::json::parse(content,nullptr,false);
    if (!doc.is_object() || !doc.contains("fasriteAccounts") || !doc.at("fasriteAccounts").is_object())
        throw std::invalid_argument("Incompatible account database. Choose a separate --location or --accountStorePath.");
    for (const auto& [name,flag]:doc.at("fasriteAccounts").items()) {
        const auto key=lower(trimmed(name));
        if (key.empty() || !flag.is_boolean()) throw std::invalid_argument("Invalid stored account");
        if (!values.emplace(key,flag.get<bool>()).second)
            throw std::invalid_argument("Account configuration contains duplicate account '"+key+"'");
    }
    co_return values;
}

promise<bool> account_store::open(storage& reader) {
    auto values=co_await persisted(reader);
    const auto original=values;
    for (const auto& [name,flag]:supplied) values[lower(trimmed(name))]=flag;
    if (!memory && original!=values) {
        nlohmann::json doc={{"fasriteAccounts",values}};
        co_await reader.write_config(path,doc.dump());
    }
    active=std::move(values);
    co_return true;
}

void account_store::clean() {
    if (active) throw std::logic_error("Account store is open");
    if (!memory) std::filesystem::remove(path);
}

bool account_store::any_enabled(bool configured) const {
    const auto& values=active && !configured ? *active : supplied;
    return std::any_of(values.begin(),values.end(),[](const auto& entry){return entry.second;});
}

std::optional<bool> account_store::versioning(string_view name) const {
    if (!active) throw std::invalid_argument("Account model collection is not initialized");
    auto it=active->find(lower(trimmed(name)));
    if (it==active->end()) return {};
    return it->second;
}
} // namespace fasrite
