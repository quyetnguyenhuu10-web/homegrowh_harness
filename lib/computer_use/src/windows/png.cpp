#include "backend.h"
#include "../error.h"

#include <Windows.h>
#include <wincodec.h>
#include <wrl/client.h>

#include <array>
#include <cstdint>
#include <cstring>
#include <limits>
#include <utility>
#include <vector>

namespace computer_use::detail::windows
{
    namespace
    {
        template <typename T>
        using ResultT = Result<T>;

        void check_hresult(HRESULT hr, const char* api)
        {
            if (FAILED(hr)) throw ErrorException(os_error("encode_png", api,
                static_cast<std::uint32_t>(hr), "hresult"));
        }

        struct ScopedCom final
        {
            bool initialized = false;
            ScopedCom()
            {
                check_hresult(CoInitializeEx(nullptr, COINIT_MULTITHREADED), "CoInitializeEx");
                initialized = true;
            }
            ~ScopedCom() noexcept { if (initialized) CoUninitialize(); }
        };
    }

    Result<std::vector<std::uint8_t>> encode_png(const Capture& source)
    {
        if (source.bmp.size() < sizeof(BITMAPFILEHEADER) + sizeof(BITMAPINFOHEADER))
            return ResultT<std::vector<std::uint8_t>>::failure(error("encode_png", "validation_error",
                "BMP is missing file or DIB header"));
        BITMAPFILEHEADER file{};
        BITMAPINFOHEADER header{};
        std::memcpy(&file, source.bmp.data(), sizeof(file));
        std::memcpy(&header, source.bmp.data() + sizeof(file), sizeof(header));
        const std::uint64_t pixels = static_cast<std::uint64_t>(source.width) * source.height;
        const std::uint64_t image_bytes = pixels * 4;
        if (source.width == 0 || source.height == 0 || pixels > 16ULL * 1024 * 1024
            || source.width > INT_MAX || source.height > INT_MAX
            || file.bfType != 0x4d42 || header.biSize != sizeof(BITMAPINFOHEADER)
            || header.biWidth != static_cast<LONG>(source.width)
            || header.biHeight != -static_cast<LONG>(source.height)
            || header.biPlanes != 1 || header.biBitCount != 32 || header.biCompression != BI_RGB
            || file.bfOffBits != sizeof(BITMAPFILEHEADER) + sizeof(BITMAPINFOHEADER)
            || file.bfOffBits + image_bytes != source.bmp.size())
            return ResultT<std::vector<std::uint8_t>>::failure(error("encode_png", "validation_error",
                "Expected an uncompressed top-down 32-bit BMP from computer_use capture"));

        // GDI's BI_RGB 32-bit pixels are BGRX, not guaranteed alpha-opaque.
        // Convert explicitly to 24-bit BGR, so encoded PNG cannot become
        // transparent when the framebuffer leaves the fourth byte unset.
        const std::size_t stride = static_cast<std::size_t>(source.width) * 3;
        std::vector<BYTE> bgr(pixels * 3);
        const BYTE* source_pixels = source.bmp.data() + file.bfOffBits;
        for (std::size_t i = 0; i < pixels; ++i)
            std::memcpy(bgr.data() + i * 3, source_pixels + i * 4, 3);

        ScopedCom com;
        using Microsoft::WRL::ComPtr;
        ComPtr<IWICImagingFactory> factory;
        check_hresult(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
            IID_PPV_ARGS(factory.GetAddressOf())), "CoCreateInstance(WICImagingFactory)");
        ComPtr<IStream> stream;
        check_hresult(CreateStreamOnHGlobal(nullptr, TRUE, stream.GetAddressOf()), "CreateStreamOnHGlobal");
        ComPtr<IWICBitmapEncoder> encoder;
        check_hresult(factory->CreateEncoder(GUID_ContainerFormatPng, nullptr, encoder.GetAddressOf()),
            "IWICImagingFactory::CreateEncoder");
        check_hresult(encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache),
            "IWICBitmapEncoder::Initialize");
        ComPtr<IWICBitmapFrameEncode> frame;
        ComPtr<IPropertyBag2> options;
        check_hresult(encoder->CreateNewFrame(frame.GetAddressOf(), options.GetAddressOf()),
            "IWICBitmapEncoder::CreateNewFrame");
        check_hresult(frame->Initialize(options.Get()), "IWICBitmapFrameEncode::Initialize");
        check_hresult(frame->SetSize(source.width, source.height), "IWICBitmapFrameEncode::SetSize");
        WICPixelFormatGUID format = GUID_WICPixelFormat24bppBGR;
        check_hresult(frame->SetPixelFormat(&format), "IWICBitmapFrameEncode::SetPixelFormat");
        if (!IsEqualGUID(format, GUID_WICPixelFormat24bppBGR))
            return ResultT<std::vector<std::uint8_t>>::failure(error("encode_png", "unsupported_operation",
                "WIC PNG encoder rejected native 24-bit BGR input"));
        check_hresult(frame->WritePixels(source.height, static_cast<UINT>(stride),
            static_cast<UINT>(bgr.size()), bgr.data()), "IWICBitmapFrameEncode::WritePixels");
        check_hresult(frame->Commit(), "IWICBitmapFrameEncode::Commit");
        check_hresult(encoder->Commit(), "IWICBitmapEncoder::Commit");

        STATSTG stats{};
        check_hresult(stream->Stat(&stats, STATFLAG_NONAME), "IStream::Stat");
        if (stats.cbSize.QuadPart == 0 || stats.cbSize.QuadPart > 128ULL * 1024 * 1024)
            return ResultT<std::vector<std::uint8_t>>::failure(error("encode_png", "resource_error",
                "Encoded PNG exceeds the configured 128MiB limit"));
        LARGE_INTEGER origin{};
        check_hresult(stream->Seek(origin, STREAM_SEEK_SET, nullptr), "IStream::Seek");
        std::vector<std::uint8_t> result(static_cast<std::size_t>(stats.cbSize.QuadPart));
        ULONG read = 0;
        check_hresult(stream->Read(result.data(), static_cast<ULONG>(result.size()), &read), "IStream::Read");
        if (read != result.size())
            return ResultT<std::vector<std::uint8_t>>::failure(error("encode_png", "protocol_error",
                "WIC PNG stream ended before the reported length", {{"read", read}, {"expected", result.size()}}));
        return ResultT<std::vector<std::uint8_t>>::success(std::move(result));
    }
}
