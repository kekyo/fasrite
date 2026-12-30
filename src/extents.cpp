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
            metrics::extent_refs.calls+=root->segments.size();
            metrics::extent_copy.bytes+=root->segments.size()*sizeof(segment);
        }
        root=std::make_shared<layout>(*root);
    }
    return *root;
}

void extent_list::link(const std::shared_ptr<leaf>& data) {
    auto& l=edit();
    l.segments.push_back({l.bytes,l.count,data});
    l.count+=data->items.size();
    l.bytes+=data->bytes;
    l.inline_bytes+=data->inline_bytes;
}

size_t extent_list::locate(size_t index) const {
    const auto& segments=root->segments;
    if (index>=segments.back().first) return segments.size()-1;
    auto next=std::upper_bound(segments.begin(),segments.end(),index,
        [](size_t i,const segment& s){return i<s.first;});
    return static_cast<size_t>(next-segments.begin()-1);
}

const extent& extent_list::operator[](size_t index) const {
    const auto& s=root->segments[locate(index)];
    return s.data->items[index-s.first];
}

uint64_t extent_list::offset(size_t index) const {
    if (index==size()) return root?root->bytes:0;
    const auto& s=root->segments[locate(index)];
    return s.offset+s.data->items[index-s.first].logical;
}

extent& extent_list::writable(size_t index) {
    edit();
    auto& s=root->segments[locate(index)];
    if (!s.data.unique()) {
        if (metrics::enabled) {
            ++metrics::extent_alloc.calls;
            metrics::extent_refs.calls+=s.data->items.size();
            metrics::extent_copy.bytes+=s.data->items.size()*sizeof(extent);
        }
        s.data=std::make_shared<leaf>(*s.data);
    }
    return s.data->items[index-s.first];
}

void extent_list::push_back(extent item) {
    auto& l=edit();
    if (l.segments.empty() || l.segments.back().data->items.size()>=64) {
        if (metrics::enabled) ++metrics::extent_alloc.calls;
        link(std::make_shared<leaf>());
    }
    auto& page=l.segments.back().data;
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
    auto& page=*root->segments.back().data;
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
    for (const auto& s:other.root->segments) {
        if (s.data->items.size()>=16) link(s.data);
        else for (const auto& item:s.data->items) push_back(item);
    }
}

size_t extent_list::shared_prefix(const extent_list& other) const {
    if (root==other.root) return size();
    if (!root || !other.root) return 0;
    size_t count=0;
    for (size_t i=0;i<std::min(root->segments.size(),other.root->segments.size());++i) {
        const auto& page=root->segments[i].data;
        if (page!=other.root->segments[i].data) break;
        count+=page->items.size();
    }
    return count;
}

extent_list extent_list::range(uint64_t start,uint64_t length) const {
    extent_list result;
    if (!length || !root || start>=root->bytes) return result;
    const auto& segments=root->segments;
    auto it=std::prev(std::upper_bound(segments.begin(),segments.end(),start,
        [](uint64_t pos,const segment& s){return pos<s.offset;}));
    for (;length && it!=segments.end();++it) {
        const auto& page=*it->data;
        if (it->offset==start && length>=page.bytes) {
            result.link(it->data);
            start+=page.bytes;
            length-=page.bytes;
            continue;
        }
        const auto& items=page.items;
        auto pos=std::prev(std::upper_bound(items.begin(),items.end(),start-it->offset,
            [](uint64_t byte,const extent& e){return byte<e.logical;}));
        for (;length && pos!=items.end();++pos) {
            const auto skip=start-it->offset-pos->logical;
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
