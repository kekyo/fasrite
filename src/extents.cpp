/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include "storage.h"
#include "metrics.h"
#include <algorithm>

namespace fasrite {
extent_list::layout& extent_list::edit() {
    if (!root) {
        if (metrics::enabled) ++metrics::extent_alloc.calls;
        root=std::make_shared<layout>();
    }
    else if (!root.unique()) {
        if (metrics::enabled) {
            ++metrics::extent_alloc.calls;
            metrics::extent_refs.calls+=1+bool(root->prefix);
            metrics::extent_copy.bytes+=sizeof(segment)+sizeof(root->prefix);
        }
        root=std::make_shared<layout>(*root);
    }
    return *root;
}

std::vector<extent_list::segment>& extent_list::layout::edit_prefix() {
    if (!prefix) {
        if (metrics::enabled) ++metrics::extent_alloc.calls;
        prefix=std::make_shared<std::vector<segment>>();
    } else if (!prefix.unique()) {
        if (metrics::enabled) {
            ++metrics::extent_alloc.calls;
            metrics::extent_refs.calls+=prefix->size();
            metrics::extent_copy.bytes+=prefix->size()*sizeof(segment);
        }
        auto next=std::make_shared<std::vector<segment>>();
        next->reserve(prefix->size()+1);
        next->assign(prefix->begin(),prefix->end());
        prefix=std::move(next);
    }
    return *prefix;
}

void extent_list::link(const std::shared_ptr<leaf>& data) {
    auto& l=edit();
    if (l.tail.data) l.edit_prefix().push_back(std::move(l.tail));
    l.tail={l.bytes,l.count,data};
    l.count+=data->items.size();
    l.bytes+=data->bytes;
    l.inline_bytes+=data->inline_bytes;
}

size_t extent_list::locate(size_t index) const {
    if (index>=root->tail.first) return root->completed();
    const auto& segments=*root->prefix;
    auto next=std::upper_bound(segments.begin(),segments.end(),index,
        [](size_t i,const segment& s){return i<s.first;});
    return static_cast<size_t>(next-segments.begin()-1);
}

const extent& extent_list::operator[](size_t index) const {
    const auto& s=root->at(locate(index));
    return s.data->items[index-s.first];
}

uint64_t extent_list::offset(size_t index) const {
    if (index==size()) return root?root->bytes:0;
    const auto& s=root->at(locate(index));
    return s.offset+s.data->items[index-s.first].logical;
}

extent& extent_list::writable(size_t index) {
    edit();
    const auto i=locate(index);
    auto& s=i==root->completed()?root->tail:root->edit_prefix()[i];
    if (!s.data.unique()) {
        if (metrics::enabled) {
            ++metrics::extent_alloc.calls;
            metrics::extent_refs.calls+=s.data->items.size();
            metrics::extent_copy.bytes+=s.data->items.size()*sizeof(extent);
        }
        auto next=std::make_shared<leaf>();
        next->items.reserve(s.data->items.size()+1);
        *next=*s.data;
        s.data=std::move(next);
    }
    return s.data->items[index-s.first];
}

void extent_list::push_back(extent item) {
    auto& l=edit();
    if (!l.tail.data || l.tail.data->items.size()>=64) {
        if (metrics::enabled) ++metrics::extent_alloc.calls;
        link(std::make_shared<leaf>());
    }
    auto& page=l.tail.data;
    if (!page.unique()) writable(size()-1);
    item.logical=page->bytes;
    page->bytes+=item.size;
    l.bytes+=item.size;
    if (item.memory) {
        page->inline_bytes+=item.size;
        l.inline_bytes+=item.size;
    }
    ++l.count;
    page->items.push_back(std::move(item));
}

void extent_list::extend(uint64_t bytes) {
    auto& last=writable(size()-1);
    auto& page=*root->tail.data;
    last.size+=bytes;
    root->bytes+=bytes;
    page.bytes+=bytes;
    if (last.memory) {
        root->inline_bytes+=bytes;
        page.inline_bytes+=bytes;
    }
}

void extent_list::append(const extent_list& other) {
    if (other.empty()) return;
    for (size_t i=0;i<=other.root->completed();++i) {
        const auto& s=other.root->at(i);
        if (s.data->items.size()>=16) link(s.data);
        else for (const auto& item:s.data->items) push_back(item);
    }
}

size_t extent_list::shared_prefix(const extent_list& other) const {
    if (root==other.root) return size();
    if (!root || !other.root) return 0;
    if (root->prefix==other.root->prefix)
        return root->tail.data==other.root->tail.data?size():root->tail.first;
    size_t count=0;
    for (size_t i=0;i<=std::min(root->completed(),other.root->completed());++i) {
        const auto& page=root->at(i).data;
        if (page!=other.root->at(i).data) break;
        count+=page->items.size();
    }
    return count;
}

extent_list extent_list::range(uint64_t start,uint64_t length) const {
    extent_list result;
    if (!length || !root || start>=root->bytes) return result;
    if (!start && length>=root->bytes) return *this;
    size_t i=root->completed();
    if (start<root->tail.offset) {
        const auto& segments=*root->prefix;
        const auto next=std::upper_bound(segments.begin(),segments.end(),start,
            [](uint64_t pos,const segment& s){return pos<s.offset;});
        i=static_cast<size_t>(next-segments.begin()-1);
    }
    for (;length && i<=root->completed();++i) {
        const auto& s=root->at(i);
        const auto& page=*s.data;
        if (s.offset==start && length>=page.bytes) {
            result.link(s.data);
            start+=page.bytes;
            length-=page.bytes;
            continue;
        }
        const auto& items=page.items;
        auto pos=std::prev(std::upper_bound(items.begin(),items.end(),start-s.offset,
            [](uint64_t byte,const extent& e){return byte<e.logical;}));
        for (;length && pos!=items.end();++pos) {
            const auto skip=start-s.offset-pos->logical;
            const auto take=std::min(length,pos->size-skip);
            if (metrics::enabled) {
                ++metrics::extent_scan.calls;
                metrics::extent_copy.bytes+=sizeof(extent);
            }
            result.push_back({pos->memory,pos->offset==extent::hole?extent::hole:pos->offset+skip,take,pos->pin});
            length-=take;
            start+=take;
        }
    }
    return result;
}
} // namespace fasrite
