#include "emit_tool_protocol.h"
#include <iomanip>
#include <sstream>
#include <string>

namespace
{
    using Json = nlohmann::ordered_json;
    std::string literal(const std::string& value)
    {
        std::ostringstream text;
        text << '"';
        for (const unsigned char ch : value)
        {
            if (ch == '"' || ch == '\\') text << '\\' << static_cast<char>(ch);
            else if (ch >= 32 && ch < 127) text << static_cast<char>(ch);
            else text << '\\' << std::oct << std::setfill('0') << std::setw(3) << static_cast<unsigned int>(ch) << std::dec;
        }
        text << '"';
        return text.str();
    }
    void path(std::ostream& output, const Json& steps)
    {
        output << "{";
        for (const auto& step : steps)
        {
            if (step.is_string() && step == "*") output << "{PathStep::Kind::each, {}, 0},";
            else if (step.is_string())
            {
                const auto& key = step.get_ref<const std::string&>();
                output << "{PathStep::Kind::key, std::string{" << literal(key) << "," << key.size() << "}, 0},";
            }
            else output << "{PathStep::Kind::index, {}, " << step.get<std::uint64_t>() << "ULL},";
        }
        output << "}";
    }
    void json(std::ostream& output, const Json& value)
    {
        output << "nlohmann::json::parse(" << literal(value.dump()) << ")";
    }
    void profile(std::ostream& output, const Json& value)
    {
        output << "{\n                {";
        if (value.contains("ignore"))
            for (const auto& ignored : value.at("ignore"))
            {
                const auto& text = ignored.get_ref<const std::string&>();
                output << "std::string{" << literal(text) << "," << text.size() << "},";
            }
        output << "}, Order::" << value.at("order").get<std::string>() << ",\n                {";
        for (const auto& rule : value.at("rules"))
        {
            output << "\n                    {";
            path(output, rule.at("select"));
            output << ",";
            path(output, rule.at("identity").at("path"));
            output << ",";
            if (rule.contains("when"))
            {
                output << "Predicate{";
                path(output, rule.at("when").at("path"));
                output << ",";
                json(output, rule.at("when").at("equals"));
                output << "}";
            }
            else output << "std::nullopt";
            output << ",{";
            if (rule.contains("fields"))
                for (const auto& [target, mapping] : rule.at("fields").items())
                {
                    output << "{Field::" << target << ",";
                    path(output, mapping.value("path", Json::array()));
                    output << ",";
                    if (mapping.contains("value")) json(output, mapping.at("value"));
                    else output << "std::nullopt";
                    output << ",Merge::" << mapping.at("merge").get<std::string>() << "},";
                }
            output << "}," << (rule.value("end", false) ? "true" : "false") << "},";
        }
        output << "\n                }, Completion::" << value.at("completion").at("policy").get<std::string>() << ", {";
        for (const auto& field : value.at("completion").at("required")) output << "Field::" << field.get<std::string>() << ",";
        output << "}\n            }";
    }
}
void emit_tool_protocol(std::ostream& output, const Json& schema)
{
    output << "    namespace tool_detail\n    {\n"
        << "        const Protocol* generated_tool_protocol(Provider selected)\n"
        << "        {\n";
    std::size_t index = 0;
    for (const auto& [name, value] : schema.at("tool_stream_profiles").items())
    {
        (void)name;
        output << "            static const Protocol profile_" << index++ << " = ";
        profile(output, value);
        output << ";\n";
    }
    output << "            switch (selected)\n            {\n";
    for (const auto& provider : schema.at("providers"))
    {
        std::size_t selected = 0;
        for (const auto& [name, value] : schema.at("tool_stream_profiles").items())
        {
            (void)value;
            if (name == provider.at("tool_stream_protocol").get<std::string>()) break;
            ++selected;
        }
        output << "                case Provider::" << provider.at("id").get<std::string>()
            << ": return &profile_" << selected << ";\n";
    }
    output << "            }\n            return nullptr;\n        }\n    }\n\n";
}
