#include "encode_png.h"

#include <Windows.h>
#include <wincodec.h>
#include <wrl/client.h>

#include <cstdint>
#include <cstring>
#include <limits>
#include <string>
#include <utility>
#include <vector>

namespace computer_use_v2::detail::windows
{
    using Microsoft::WRL::ComPtr;

    namespace
    {
        constexpr std::uint64_t max_png_bytes = 10ULL * 1024 * 1024;

        NativeError hresult_error(const char* api, HRESULT result, std::string message)
        {
            return {"encode_png", "system_error", std::move(message), api, "hresult",
                static_cast<std::uint32_t>(result)};
        }

        struct ComContext final
        {
            HRESULT result = E_FAIL;
            bool uninitialize = false;

            ComContext() noexcept
            {
                result = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
                uninitialize = result == S_OK || result == S_FALSE;
            }

            ~ComContext() noexcept
            {
                if (uninitialize) CoUninitialize();
            }

            [[nodiscard]] bool usable() const noexcept
            {
                return SUCCEEDED(result) || result == RPC_E_CHANGED_MODE;
            }
        };
    }

    NativeResult<std::vector<std::uint8_t>> encode_png(const WindowCapture& capture)
    {
        const auto pixels = static_cast<std::uint64_t>(capture.width) * capture.height;
        const auto expected = pixels * 4;
        if (capture.width == 0 || capture.height == 0
            || capture.width > 8192 || capture.height > 8192 || pixels > 40'000'000
            || expected != capture.pixels.size())
            return NativeResult<std::vector<std::uint8_t>>::failure({"encode_png", "validation_error",
                "Capture must contain valid top-down 32-bit BGRX pixels", "WindowCapture",
                "validation", 0});

        const std::size_t stride = static_cast<std::size_t>(capture.width) * 3;
        std::vector<BYTE> bgr(static_cast<std::size_t>(pixels) * 3);
        for (std::size_t index = 0; index < pixels; ++index)
            std::memcpy(bgr.data() + index * 3, capture.pixels.data() + index * 4, 3);

        ComContext com;
        if (!com.usable())
            return NativeResult<std::vector<std::uint8_t>>::failure(
                hresult_error("CoInitializeEx", com.result, "COM initialization for PNG encoding failed"));

        ComPtr<IWICImagingFactory> factory;
        HRESULT result = CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
            IID_PPV_ARGS(factory.GetAddressOf()));
        if (FAILED(result)) return NativeResult<std::vector<std::uint8_t>>::failure(
            hresult_error("CoCreateInstance(WICImagingFactory)", result,
                "Creating WIC imaging factory failed"));

        ComPtr<IStream> stream;
        result = CreateStreamOnHGlobal(nullptr, TRUE, stream.GetAddressOf());
        if (FAILED(result)) return NativeResult<std::vector<std::uint8_t>>::failure(
            hresult_error("CreateStreamOnHGlobal", result, "Creating PNG memory stream failed"));

        ComPtr<IWICBitmapEncoder> encoder;
        result = factory->CreateEncoder(GUID_ContainerFormatPng, nullptr, encoder.GetAddressOf());
        if (FAILED(result)) return NativeResult<std::vector<std::uint8_t>>::failure(
            hresult_error("IWICImagingFactory::CreateEncoder", result, "Creating PNG encoder failed"));
        result = encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache);
        if (FAILED(result)) return NativeResult<std::vector<std::uint8_t>>::failure(
            hresult_error("IWICBitmapEncoder::Initialize", result, "Initializing PNG encoder failed"));

        ComPtr<IWICBitmapFrameEncode> frame;
        ComPtr<IPropertyBag2> options;
        result = encoder->CreateNewFrame(frame.GetAddressOf(), options.GetAddressOf());
        if (FAILED(result)) return NativeResult<std::vector<std::uint8_t>>::failure(
            hresult_error("IWICBitmapEncoder::CreateNewFrame", result, "Creating PNG frame failed"));
        result = frame->Initialize(options.Get());
        if (FAILED(result)) return NativeResult<std::vector<std::uint8_t>>::failure(
            hresult_error("IWICBitmapFrameEncode::Initialize", result, "Initializing PNG frame failed"));
        result = frame->SetSize(capture.width, capture.height);
        if (FAILED(result)) return NativeResult<std::vector<std::uint8_t>>::failure(
            hresult_error("IWICBitmapFrameEncode::SetSize", result, "Setting PNG dimensions failed"));

        WICPixelFormatGUID format = GUID_WICPixelFormat24bppBGR;
        result = frame->SetPixelFormat(&format);
        if (FAILED(result)) return NativeResult<std::vector<std::uint8_t>>::failure(
            hresult_error("IWICBitmapFrameEncode::SetPixelFormat", result, "Setting PNG pixel format failed"));
        if (!IsEqualGUID(format, GUID_WICPixelFormat24bppBGR))
            return NativeResult<std::vector<std::uint8_t>>::failure({"encode_png", "unsupported_operation",
                "WIC PNG encoder rejected 24-bit BGR input", "IWICBitmapFrameEncode::SetPixelFormat",
                "wic", 0});

        if (stride > std::numeric_limits<UINT>::max() || bgr.size() > std::numeric_limits<UINT>::max())
            return NativeResult<std::vector<std::uint8_t>>::failure({"encode_png", "validation_error",
                "PNG pixel buffer exceeds WIC input limits", "IWICBitmapFrameEncode::WritePixels",
                "validation", 0});
        result = frame->WritePixels(capture.height, static_cast<UINT>(stride),
            static_cast<UINT>(bgr.size()), bgr.data());
        if (FAILED(result)) return NativeResult<std::vector<std::uint8_t>>::failure(
            hresult_error("IWICBitmapFrameEncode::WritePixels", result, "Writing PNG pixels failed"));
        result = frame->Commit();
        if (FAILED(result)) return NativeResult<std::vector<std::uint8_t>>::failure(
            hresult_error("IWICBitmapFrameEncode::Commit", result, "Committing PNG frame failed"));
        result = encoder->Commit();
        if (FAILED(result)) return NativeResult<std::vector<std::uint8_t>>::failure(
            hresult_error("IWICBitmapEncoder::Commit", result, "Committing PNG stream failed"));

        STATSTG stats{};
        result = stream->Stat(&stats, STATFLAG_NONAME);
        if (FAILED(result)) return NativeResult<std::vector<std::uint8_t>>::failure(
            hresult_error("IStream::Stat", result, "Reading PNG stream size failed"));
        if (stats.cbSize.QuadPart == 0 || stats.cbSize.QuadPart > max_png_bytes)
            return NativeResult<std::vector<std::uint8_t>>::failure({"encode_png", "resource_error",
                "Encoded PNG exceeds the 10 MiB image transport limit", "IStream::Stat",
                "resource", static_cast<std::uint64_t>(stats.cbSize.QuadPart)});

        LARGE_INTEGER origin{};
        result = stream->Seek(origin, STREAM_SEEK_SET, nullptr);
        if (FAILED(result)) return NativeResult<std::vector<std::uint8_t>>::failure(
            hresult_error("IStream::Seek", result, "Rewinding PNG stream failed"));

        std::vector<std::uint8_t> output(static_cast<std::size_t>(stats.cbSize.QuadPart));
        ULONG read = 0;
        result = stream->Read(output.data(), static_cast<ULONG>(output.size()), &read);
        if (FAILED(result)) return NativeResult<std::vector<std::uint8_t>>::failure(
            hresult_error("IStream::Read", result, "Reading encoded PNG bytes failed"));
        if (read != output.size())
            return NativeResult<std::vector<std::uint8_t>>::failure({"encode_png", "protocol_error",
                "PNG stream ended before its reported length", "IStream::Read", "stream", read});
        return NativeResult<std::vector<std::uint8_t>>::success(std::move(output));
    }
}
