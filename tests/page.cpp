#include <iostream>
#include <string>

struct Event {
    std::string name;
    std::string date;
    bool page_moi_nhat=false;
};
void update_event(Event& event)
{
    std::string render;
    std::string history;
    if(event.page_moi_nhat == true)
    {
        render = render + event.name;
        history = history + event.name;
    }
    else
    {
        history = history + event.name; 
    }
}