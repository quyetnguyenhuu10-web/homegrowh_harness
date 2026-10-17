============================================================
C++ IPC SERVER — THIẾT KẾ TỔNG THỂ
============================================================

1. MỤC TIÊU

Xây dựng một hệ thống IPC tổng quát bằng C++,
chạy trong một executable độc lập.

Hệ thống cung cấp khả năng:
- Đăng ký địa chỉ nhận dữ liệu.
- Gửi dữ liệu tới một địa chỉ.
- Nhận dữ liệu theo địa chỉ đã đăng ký.
- Đánh thức nơi nhận khi có dữ liệu.
- Truyền nhiều luồng dữ liệu trên cùng IPC.
- Quản lý buffer có chủ sở hữu.
- Xác nhận dữ liệu đã được tiếp nhận.
- Giải phóng buffer sau xác nhận.
- Phản hồi trạng thái giao nhận về nơi gửi.
- Quản lý N worker threads.

IPC không biết:
- Module nào đang gửi.
- Module nào đang nhận.
- Nội dung dữ liệu có ý nghĩa gì.
- Bên nhận xử lý dữ liệu như thế nào.

IPC chỉ chịu trách nhiệm vận chuyển dữ liệu,
quản lý địa chỉ, buffer và trạng thái giao nhận.


============================================================
2. NGUYÊN TẮC KIẾN TRÚC
============================================================

- Một IPC Server là một process độc lập.
- Số worker threads được truyền khi khởi động.
- Không hardcode số lượng worker.
- Mỗi địa chỉ có một owner đang hoạt động.
- Một owner có thể đăng ký nhiều địa chỉ.
- Mỗi địa chỉ được gán cho một worker.
- Một worker có thể quản lý nhiều địa chỉ.
- Mỗi địa chỉ có buffer riêng.
- Buffer thuộc quyền quản lý của IPC Server.
- Các worker không trực tiếp sửa buffer của nhau.
- Một kết nối IPC có thể phục vụ nhiều địa chỉ.
- Mỗi message có message_id riêng.
- Dữ liệu cùng địa chỉ được giữ đúng thứ tự.
- Không tự động gửi lại message chưa xác nhận.
- Không giữ message vô thời hạn.
- Không yêu cầu xác nhận xử lý nghiệp vụ.
- Không tạo ACK cho ACK hoặc phản hồi trạng thái.

Module nội bộ có thể dùng buffer, callback
hoặc gọi hàm trực tiếp.

Giao tiếp giữa các module độc lập phải đi
qua contract IPC.

Muốn mở rộng độc lập có thể khởi chạy
thêm IPC Server process riêng.

Mỗi process có registry, worker và buffer riêng.


============================================================
3. PUBLIC API
============================================================

3.1. start_ipc(n_threads) -> result

Input:
    n_threads:
        Số worker threads cần tạo.

Output:
    result:
        Kết quả khởi động.

    error:
        Nguyên nhân thất bại.

Luồng:
    Kiểm tra n_threads.
    Khởi tạo Address Registry.
    Khởi tạo N worker threads.
    Khởi tạo vùng quản lý buffer.
    Đăng ký địa chỉ "ipc.control".
    Khởi động đường truyền IPC.
    Bắt đầu tiếp nhận yêu cầu.


------------------------------------------------------------

3.2. register(address) -> handle

Input:
    address:
        Địa chỉ muốn đăng ký.

Output:
    handle:
        Danh tính và quyền truy cập địa chỉ.

    error:
        Nguyên nhân thất bại.

Luồng:
    Kiểm tra địa chỉ hợp lệ.
    Kiểm tra địa chỉ chưa có owner.
    Chọn worker phụ trách.
    Tạo đăng ký sở hữu.
    Gắn địa chỉ với worker.
    Khởi tạo buffer thuộc địa chỉ.
    Trả handle.


------------------------------------------------------------

3.3. send(address, data, reply_address?) -> message_id

Input:
    address:
        Địa chỉ đích.

    data:
        Dữ liệu cần gửi.

    reply_address:
        Địa chỉ nhận phản hồi, không bắt buộc.
        Nếu có, phải thuộc quyền sử dụng
        của caller.

Output:
    message_id:
        Danh tính của message được tiếp nhận.

    error:
        Nguyên nhân không thể tiếp nhận.

Luồng:
    Gửi yêu cầu tới IPC Server.
    Kiểm tra địa chỉ đích.
    Kiểm tra địa chỉ phản hồi nếu có.
    Xác định worker phụ trách.
    Tạo message_id.
    Lưu dữ liệu vào buffer.
    Lưu địa chỉ phản hồi nếu có.
    Đánh thức worker.
    Trả message_id.

    Nếu có reply_address:
        Server gửi trạng thái accepted.

Lưu ý:
    accepted chỉ có nghĩa Server đã
    tiếp nhận dữ liệu vào buffer.

    Không có nghĩa bên nhận đã nhận.


------------------------------------------------------------

3.4. receive(handle) -> message

Input:
    handle:
        Quyền đọc địa chỉ đã đăng ký.

Output:
    message:
        Dữ liệu hoặc thông báo nhận được.

    error:
        Lỗi nhận hoặc trạng thái đóng.

Luồng:
    Kiểm tra quyền đọc.
    Chờ dữ liệu qua IPC.

    Nếu chưa có dữ liệu:
        Tiếp tục chờ, không polling liên tục.

    Khi có dữ liệu:
        Nhận đầy đủ message.
        Tiếp quản payload phía client.

        Nếu là message dữ liệu:
            Tự động gửi ACK(message_id)
            tới "ipc.control".

        Nếu là phản hồi trạng thái:
            Không gửi ACK dây chuyền.

        Trả message cho caller.


------------------------------------------------------------

3.5. unregister(handle) -> result

Input:
    handle:
        Handle địa chỉ muốn hủy.

Output:
    result:
        Kết quả hủy đăng ký.

    error:
        Nguyên nhân thất bại.

Luồng:
    Kiểm tra quyền sở hữu.
    Đánh dấu địa chỉ đang đóng.
    Ngừng tiếp nhận dữ liệu mới.
    Đánh thức các thao tác đang chờ.
    Xử lý message còn tồn theo chính sách.
    Giải phóng buffer.
    Xóa đăng ký.
    Trả kết quả.


============================================================
4. INTERNAL API
============================================================

QUY TẮC CHUNG:

- Mỗi hàm nội bộ chỉ thực hiện một trách nhiệm.
- Hàm nội bộ không gọi hàm nội bộ khác.
- Public API và các vòng điều phối cấp cao
  trực tiếp gọi nhiều hàm nội bộ.
- Không tạo chuỗi hàm gọi lồng nhau.
- Không xử lý logic nghiệp vụ.
- Không phụ thuộc module bên ngoài.
- Các thao tác đồng thời phải được đồng bộ
  để không gây mất dữ liệu hoặc sai ownership.


------------------------------------------------------------
NHÓM A — KHỞI TẠO
------------------------------------------------------------

validate_thread_count(n_threads) -> result

create_registry() -> result

create_workers(n_threads) -> result

create_worker_buffers(n_threads) -> result

create_control_address() -> result

start_transport() -> result

stop_workers() -> result


------------------------------------------------------------
NHÓM B — ĐỊA CHỈ VÀ OWNER
------------------------------------------------------------

validate_address(address) -> result

check_address_available(address) -> result

create_registration(address, connection) -> handle

find_address(address) -> registration

validate_owner(handle, connection) -> result

remove_registration(handle) -> result

mark_address_closing(handle) -> result

check_address_state(address) -> state


------------------------------------------------------------
NHÓM C — WORKER
------------------------------------------------------------

select_worker(address) -> worker_id

assign_address(address, worker_id) -> result

find_worker(address) -> worker_id

wake_worker(worker_id) -> result

wait_worker(worker_id) -> result

check_worker_state(worker_id) -> state


------------------------------------------------------------
NHÓM D — BUFFER
------------------------------------------------------------

create_buffer(address, worker_id) -> result

write_buffer(address, message) -> result

peek_buffer(address) -> message | empty

mark_inflight(message_id) -> result

find_inflight(message_id) -> message

release_buffer_item(message_id) -> result

check_buffer_limit(address) -> result

destroy_buffer(address) -> result


------------------------------------------------------------
NHÓM E — ĐƯỜNG TRUYỀN
------------------------------------------------------------

read_transport(connection) -> frame

write_transport(connection, frame) -> result

get_connection(address) -> connection

validate_frame(frame) -> result

generate_message_id() -> message_id


------------------------------------------------------------
NHÓM F — ACK
------------------------------------------------------------

validate_ack(message_id, connection) -> result

find_ack_message(message_id) -> message

mark_confirmed(message_id) -> result

mark_unconfirmed(message_id) -> result

check_ack_deadline(message_id) -> result

check_inflight_limit(worker_id) -> result


------------------------------------------------------------
NHÓM G — ĐIỀU KHIỂN
------------------------------------------------------------

identify_control_message(frame) -> control_type

validate_control_message(frame) -> result

read_control_message() -> frame

wake_control_worker() -> result


------------------------------------------------------------
NHÓM H — PHẢN HỒI
------------------------------------------------------------

validate_reply_address(address, connection) -> result

store_reply_address(message_id, address) -> result

find_reply_address(message_id) -> address | none

create_receipt(message_id, status) -> frame

write_receipt(address, frame) -> result

release_reply_record(message_id) -> result


------------------------------------------------------------
NHÓM I — DEBUG VÀ LỖI
------------------------------------------------------------

record_event(message_id, stage) -> result

record_error(error) -> result


============================================================
5. ĐỊA CHỈ ĐIỀU KHIỂN
============================================================

Địa chỉ dành riêng:

    ipc.control

Được đăng ký tự động khi Server khởi động.

Chức năng:
    Nhận ACK.
    Nhận các lệnh điều khiển nội bộ.

Quy tắc:
    - Client không được chiếm địa chỉ này.
    - ACK sử dụng cùng đường truyền IPC.
    - Không cần stdin.
    - Không cần Named Pipe riêng.
    - Không cần executable riêng.
    - Không tạo ACK cho ACK.
    - Không tạo phản hồi vô hạn.
    - ACK được ưu tiên xử lý.
    - Không để ACK bị chặn bởi buffer dữ liệu đầy.
    - Kiểm tra message_id và kết nối xác nhận.

ACK là một frame điều khiển riêng.

Nó không phải message dữ liệu thông thường
cần tiếp tục chờ xác nhận.


============================================================
6. LUỒNG SERVER TIẾP NHẬN SEND
============================================================

Khi nhận SEND:

    validate_frame(frame)

    find_address(address)

    check_address_state(address)

    validate_reply_address(reply_address, connection)
        Nếu reply_address được cung cấp.

    find_worker(address)

    check_buffer_limit(address)

    generate_message_id()

    write_buffer(address, message)

    store_reply_address(message_id, reply_address)
        Nếu reply_address được cung cấp.

    wake_worker(worker_id)

    Trả kết quả tiếp nhận message_id.

    Nếu có reply_address:
        create_receipt(message_id, "accepted")
        write_receipt(reply_address, receipt)


============================================================
7. LUỒNG WORKER GỬI DỮ LIỆU
============================================================

Worker được đánh thức.

LOOP:

    Chọn địa chỉ có dữ liệu đang chờ.

    peek_buffer(address)

    Nếu không còn dữ liệu:
        Quay lại trạng thái chờ.

    get_connection(address)

    write_transport(connection, message)

    Nếu thao tác ghi hoàn tất thành công:
        mark_inflight(message_id)

    Nếu thao tác ghi thất bại:
        Ghi nhận lỗi.
        Xử lý message theo chính sách lỗi.
        Phản hồi thất bại nếu có reply_address.

    Tiếp tục message kế tiếp.

Lưu ý:
    Nếu ghi bất đồng bộ, dữ liệu phải
    còn tồn tại đến khi thao tác ghi hoàn tất.

    Trạng thái IN_FLIGHT phải được thiết lập
    an toàn trước khi ACK tương ứng có thể
    được xử lý, tránh ACK đến quá sớm.

    Không gửi lại tự động khi thiếu ACK.


============================================================
8. LUỒNG CLIENT NHẬN VÀ GỬI ACK
============================================================

Client đang receive(handle).

    read_transport(connection)

    validate_frame(frame)

    Nếu là DATA:

        Nhận đầy đủ message.
        Tiếp quản payload.

        Gửi:
            address    = "ipc.control"
            type       = "ack"
            message_id = message.message_id

        Trả payload cho module nghiệp vụ.

    Nếu là RECEIPT:

        Đọc trạng thái.
        Trả thông báo cho module.
        Không gửi ACK cho RECEIPT.

    Nếu nhận thất bại:

        Trả lỗi.
        Không giả định dữ liệu đã được nhận.


============================================================
9. LUỒNG SERVER XỬ LÝ ACK
============================================================

Server nhận frame tại "ipc.control".

    validate_control_message(frame)

    identify_control_message(frame)

    Nếu type = "ack":

        find_ack_message(message_id)

        validate_ack(message_id, connection)

        mark_confirmed(message_id)

        release_buffer_item(message_id)

        find_reply_address(message_id)

        Nếu có reply_address:

            create_receipt(
                message_id,
                "delivered"
            )

            write_receipt(
                reply_address,
                receipt
            )

        release_reply_record(message_id)

Kết thúc.

Quy tắc:
    ACK trùng lặp không được xóa nhầm dữ liệu.
    ACK không hợp lệ phải trả hoặc ghi nhận lỗi.
    ACK chỉ xác nhận client nhận đủ dữ liệu.
    ACK không xác nhận xử lý nghiệp vụ thành công.


============================================================
10. MESSAGE KHÔNG CÓ ACK
============================================================

Server kiểm tra các message đang IN_FLIGHT.

    check_ack_deadline(message_id)

    Nếu chưa hết hạn:
        Tiếp tục chờ.

    Nếu hết hạn:

        mark_unconfirmed(message_id)

        record_event(
            message_id,
            "unconfirmed"
        )

        find_reply_address(message_id)

        Nếu có reply_address:

            create_receipt(
                message_id,
                "unconfirmed"
            )

            write_receipt(
                reply_address,
                receipt
            )

        release_buffer_item(message_id)

        release_reply_record(message_id)


Quy tắc:
    - Không suy đoán bên nhận đã nhận hay chưa.
    - Không tự động gửi lại.
    - Không tích tụ dữ liệu vô thời hạn.
    - Có giới hạn số message chờ ACK.
    - Có giới hạn thời gian chờ ACK.
    - ACK đến sau khi phần tử đã giải phóng
      không được tác động tới message khác.


============================================================
11. TRẠNG THÁI MESSAGE
============================================================

QUEUED
    Server đã nhận và lưu vào buffer.

SENDING
    Worker đang thực hiện gửi.

IN_FLIGHT
    Thao tác gửi hoàn tất.
    Đang chờ ACK từ client.

CONFIRMED
    Đã nhận ACK hợp lệ.

UNCONFIRMED
    Hết hạn nhưng không nhận được ACK.

FAILED
    Không thể hoàn thành thao tác gửi.

RELEASED
    Đã giải phóng tài nguyên của message.


Luồng bình thường:

    QUEUED
       |
       v
    SENDING
       |
       v
    IN_FLIGHT
       |
       v
    CONFIRMED
       |
       v
    RELEASED


Luồng không xác nhận:

    QUEUED
       |
       v
    SENDING
       |
       v
    IN_FLIGHT
       |
       v
    UNCONFIRMED
       |
       v
    RELEASED


Luồng gửi thất bại:

    QUEUED
       |
       v
    SENDING
       |
       v
    FAILED
       |
       v
    RELEASED


============================================================
12. PHẢN HỒI VỀ NƠI GỬI
============================================================

Mỗi message có thể có reply_address.

Nếu không có:
    Server vẫn thực hiện gửi bình thường.
    Không tạo phản hồi trạng thái.

Nếu có:
    Server có thể gửi:

    accepted:
        Đã tiếp nhận vào buffer.

    delivered:
        Đã nhận ACK hợp lệ.

    unconfirmed:
        Hết hạn chờ ACK.

    failed:
        Gặp lỗi trong quá trình giao nhận.


Định dạng phản hồi:

    {
        type: "receipt",
        message_id: "...",
        status: "accepted | delivered | unconfirmed | failed"
    }

Mỗi phản hồi được đưa vào đường truyền
theo địa chỉ đã đăng ký.

Server không cần biết địa chỉ đó thuộc
module nào.

Phản hồi trạng thái không sinh ACK tiếp theo.

Nếu gửi phản hồi thất bại:
    Ghi nhận lỗi.
    Không làm thay đổi kết quả giao nhận
    của message gốc.


============================================================
13. VÍ DỤ CHATCONTAINER → HOST
============================================================

ChatContainer đăng ký:

    register("chat.reply")


Host đăng ký:

    register("host.send")


ChatContainer gọi:

    send(
        address       = "host.send",
        data          = message,
        reply_address = "chat.reply"
    )


C++ Server:

    Nhận Send.
    Tìm địa chỉ "host.send".
    Cấp message_id.
    Ghi vào buffer.
    Đánh thức worker.

    Gửi accepted tới "chat.reply".


Worker:

    Gửi DATA(message_id) tới Host.


Host IPC Client:

    Nhận đầy đủ DATA.
    Tự động gửi ACK(message_id)
    tới "ipc.control".

    Trả message cho Host xử lý.


C++ Server:

    Nhận ACK.
    Kiểm tra message_id.
    Giải phóng phần tử buffer.

    Gửi delivered tới "chat.reply".


ChatContainer:

    Nhận delivered.
    Biết message đã được client phía Host
    xác nhận tiếp nhận đầy đủ.


C++ Server không biết:

    "chat.reply" thuộc ChatContainer.
    "host.send" thuộc Host.
    Message có phải tin nhắn người dùng không.
    Host đã xử lý Send thành công hay chưa.


============================================================
14. QUY TẮC BUFFER VÀ ĐỒNG THỜI
============================================================

- Mỗi buffer có một owner rõ ràng.
- Mỗi buffer thuộc một địa chỉ.
- Mỗi địa chỉ thuộc một worker.
- Worker chịu trách nhiệm gửi dữ liệu
  của những địa chỉ được phân công.
- Không giải phóng vùng nhớ còn được
  thao tác ghi bất đồng bộ sử dụng.
- Phần tử chờ ACK được giữ cho tới khi
  có ACK hoặc bị kết thúc theo chính sách.
- Phải ngăn ACK và timeout cùng giải phóng
  một phần tử hai lần.
- Kiểm tra địa chỉ và ghi buffer phải an toàn
  khi unregister xảy ra đồng thời.
- Không bỏ lỡ tín hiệu đánh thức khi dữ liệu
  đến đúng thời điểm bắt đầu chờ.
- Không để worker bận khiến ACK bị nghẽn.
- Không cho buffer tăng vô hạn.
- Không để một địa chỉ làm mất thứ tự dữ liệu
  của chính địa chỉ đó.


============================================================
15. DEBUG VÀ ERROR
============================================================

Mỗi message có message_id duy nhất
trong phạm vi cần truy vết của IPC Server.

Có thể ghi lại các mốc:

    accepted
    queued
    sending
    inflight
    confirmed
    unconfirmed
    failed
    released

Cho phép xác định:
    - Server đã nhận message chưa.
    - Message thuộc địa chỉ nào.
    - Message nằm ở worker nào.
    - Message đã được gửi chưa.
    - ACK đã đến chưa.
    - Buffer đã giải phóng chưa.
    - Message thất bại ở giai đoạn nào.

Lỗi phải giữ nguyên thông tin nguyên nhân.

Không nuốt lỗi.
Không chuyển lỗi thành chuỗi mơ hồ.
Không báo delivered khi chưa có ACK hợp lệ.

Việc ghi debug không được thay đổi
thứ tự và kết quả giao nhận.


============================================================
16. RANH GIỚI HỆ THỐNG
============================================================

C++ IPC Server không phụ thuộc:

    Host
    ChatContainer
    Session
    Provider
    Tool Runtime
    Database
    UI

Không import code nghiệp vụ.

Không xử lý payload nghiệp vụ.

Không gọi callback của module bên ngoài.

Không cho module bên ngoài trực tiếp
thao tác buffer nội bộ của Server.

Public API chỉ mô tả khả năng giao tiếp.

Internal API thực hiện các thao tác nhỏ.

Các vòng điều phối cấp cao xác định thứ tự
gọi hàm nội bộ.

Hàm nội bộ không gọi chéo nhau.


============================================================
17. KẾT QUẢ MONG MUỐN
============================================================

Một executable C++ độc lập.

Một giao thức IPC dùng chung.

N worker threads có thể cấu hình.

Nhiều địa chỉ và luồng dữ liệu.

Mỗi địa chỉ có owner và buffer rõ ràng.

Nơi gửi chỉ cần địa chỉ đích.

Nơi nhận chỉ cần đăng ký địa chỉ.

Server giao dữ liệu đúng nơi.

Server đánh thức đúng nơi.

Client xác nhận sau khi nhận đầy đủ dữ liệu.

Server giải phóng buffer sau ACK
hoặc theo chính sách hết hạn.

Server có thể phản hồi trạng thái
về địa chỉ do nơi gửi cung cấp.

Không phụ thuộc vào nghiệp vụ của bất kỳ module nào.


NGUYÊN TẮC CUỐI CÙNG:

    Module sở hữu logic của chính mình.

    IPC Server sở hữu việc giao tiếp.

    Buffer thuộc IPC Server.

    Địa chỉ quyết định nơi giao dữ liệu.

    ACK quyết định trạng thái tiếp nhận.

    Server quyết định vòng đời buffer.

    Caller không cần biết kỹ thuật bên trong.

    Các module không cần biết cách triển khai
    của nhau để có thể giao tiếp.
============================================================