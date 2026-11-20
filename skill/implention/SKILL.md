1. Đối với chính agent
- Đọc repo để xây dựng đươc bản đồ chính
- Viết ra kế hoặc sẽ làm, xác định lib, package làm kiểm chứng từng cái độc lập với tiêu chí đề ra
- Khi kế hoặc đã viết ra nhưng khi triển khai lại khó hơn dự tính thì hoàn tác dở dang dành time để nghiên cứu viết lại kế hoạch, tiêu chí, kiểm thử rồi mới tiếp tục. các bản kế hoặc cần tạo thành file, song hành trong quá trình.
- Mỗi lib, package không trộn nhiều thứ, đảm bảo tính độc lập vừa đủ để kiểm soát được edge case. 1 phiên bạn có thể không làm hết được và dừng nhưng những gì đã làm là đảm bảo đã kiểm thử, edge case, stress test, tính đúng đắn.
- mỗi khi làm xong cái nào cập nhật tình trạng trọng tâm, điểm nhạy cảm, edge case tồn đọng, cái đã giải quyết