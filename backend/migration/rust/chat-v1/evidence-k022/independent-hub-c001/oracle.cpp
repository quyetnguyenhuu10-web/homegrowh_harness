#include "wire_frame.shared_leaf.h"
#include <fstream>
#include <iostream>
#include <iomanip>
#include <bit>
#include <limits>
#include <sstream>
using namespace message_hub;
using namespace message_hub::detail;
std::string hex(const Bytes& bytes) {
    std::ostringstream s; s<<std::hex<<std::setfill('0');
    for(auto b:bytes)s<<std::setw(2)<<unsigned(b);
    return s.str();
}
Bytes raw(const std::string& s) {
    if(s.starts_with("zero:"))return Bytes(std::stoul(s.substr(5)));
    Bytes b; for(size_t i=0;i<s.size();i+=2)b.push_back(std::uint8_t(std::stoul(s.substr(i,2),nullptr,16)));return b;
}
void print_result(const std::string& id,const Result<Bytes>& r) {
    std::cout<<id<<'\t';
    if(r.ok())std::cout<<"OK\t"<<hex(*r.value);
    else {const auto&e=*r.error; std::cout<<"ERR\t"<<e.source<<'\t'<<e.operation<<'\t'<<e.type<<'\t'<<e.message<<'\t'<<e.data.size()<<'\t'<<e.causes.size();}
    std::cout<<'\n';
}
Error basic(){return {"s","o","t","m",{}, {}};}
Frame make(const std::string& id) {
    Frame f;
    if(id=="encode_empty")return f;
    if(id=="encode_nested"){
        f.kind=FrameKind::result; f.operation=Operation::send; f.request_id=UINT64_MAX; f.ok=false;
        f.address=std::string("\0\xff",2); f.handle="h"; f.reply_address="r";f.message_id="m";f.status="failed";f.payload={0,255,128};f.timeout_ms=INT64_MIN;f.workers=UINT32_MAX;
        auto e=basic(); e.source=std::string("\xff",1);e.data={nullptr,true,false,INT64_MIN,INT64_MAX,std::bit_cast<double>(UINT64_C(0x7ff8000000000011)),std::bit_cast<double>(UINT64_C(0x8000000000000000)),std::string("\0\xff",2),Bytes{0,255},DataValue::Array{nullptr,true},DataValue::Object{{"z",false},{"a",INT64_C(-9)}}};e.causes={basic()};f.error=e;
    }else if(id=="encode_text_limit")f.address=std::string(max_frame_bytes+1,'x');
    else if(id=="encode_payload_limit")f.payload=Bytes(max_frame_bytes+1);
    else if(id=="encode_aggregate_limit")f.payload=Bytes(max_frame_bytes);
    else {
        auto e=basic();
        if(id=="encode_array_limit")e.data={DataValue(DataValue::Array(4097))};
        else if(id=="encode_object_limit"){DataValue::Object o;for(int n=0;n<4097;n++)o.emplace(std::to_string(n),nullptr);e.data={o};}
        else if(id=="encode_diagnostic_limit")e.data.resize(4097);
        else if(id=="encode_cause_count_limit")e.causes.resize(4097,basic());
        else if(id.starts_with("encode_depth_value")){DataValue v=nullptr;for(int n=0;n<std::stoi(id.substr(18));n++)v=DataValue::Array{v};e.data={v};}
        else if(id.starts_with("encode_depth_cause")){for(int n=0;n<std::stoi(id.substr(18));n++){auto p=basic();p.causes={e};e=std::move(p);}}
        else throw std::runtime_error("unknown case");
        f.error=e;
    }
    return f;
}
int main(int argc,char**argv){
    if(argc!=3)return 2;
    std::ifstream r(argv[1]), e(argv[2]); if(!r||!e)return 3;
    std::string line;
    while(std::getline(r,line)){if(line.ends_with('\r'))line.pop_back();auto t=line.find('\t');if(t==std::string::npos)return 4;
        auto d=decode_frame(raw(line.substr(t+1)));
        print_result(line.substr(0,t), d.ok()?encode_frame(*d.value):Result<Bytes>::failure(*d.error));
    }
    while(std::getline(e,line)){if(line.ends_with('\r'))line.pop_back();print_result(line,encode_frame(make(line)));}
}
