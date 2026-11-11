export const statuses = [
  "CREATED", "ASSIGNED", "PICKED_UP", "IN_TRANSIT", "DELIVERED", "FAILED_DELIVERY",
] as const;

export type ShipmentStatus = typeof statuses[number];

export const statusLabels: Record<ShipmentStatus, string> = {
  CREATED: "Mới tạo",
  ASSIGNED: "Đã phân công",
  PICKED_UP: "Đã lấy hàng",
  IN_TRANSIT: "Đang vận chuyển",
  DELIVERED: "Đã giao",
  FAILED_DELIVERY: "Giao thất bại",
};
