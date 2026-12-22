export const roleLabels = {
  CUSTOMER: "Khách hàng",
  DISPATCHER: "Điều phối viên",
  DRIVER: "Tài xế",
  ADMIN: "Quản trị viên",
};
export function formatDate(value: string | null | undefined) {
  return value
    ? new Date(value).toLocaleString("vi-VN", {
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "—";
}
