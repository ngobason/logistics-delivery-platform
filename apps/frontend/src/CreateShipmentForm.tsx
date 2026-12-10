
import { useCallback, useState } from "react";
import LocationPicker from "./LocationPicker";

type Props = { token: string; onCreated: () => void };

const initial = {
  recipientName: "",
  recipientPhone: "",
  weightKg: "1",
  pickupAddress: "Hoàn Kiếm, Hà Nội",
  pickupLat: "21.0285",
  pickupLng: "105.8542",
  dropoffAddress: "Ba Đình, Hà Nội",
  dropoffLat: "21.0338",
  dropoffLng: "105.8142",
};

type FieldName = keyof typeof initial;
type Errors = Partial<Record<FieldName, string>>;

export function CreateShipmentForm({ token, onCreated }: Props) {
  const [form, setForm] = useState(initial);
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [submitting, setSubmitting] = useState(false);
  const [errors, setErrors] = useState<Errors>({});
  const [message, setMessage] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);

  const set = (name: FieldName) =>
    (e: React.ChangeEvent<HTMLInputElement>) => {
      setForm(f => ({ ...f, [name]: e.target.value }));
      setKey(crypto.randomUUID());
      setErrors(prev => ({ ...prev, [name]: undefined }));
      setMessage(null);
    };
        const updateCoordinates = (
    point: "pickup" | "dropoff",
    latitude: number,
    longitude: number,
  ) => {
    const latField = point === "pickup" ? "pickupLat" : "dropoffLat";
    const lngField = point === "pickup" ? "pickupLng" : "dropoffLng";

    setForm(f => ({
      ...f,
      [latField]: latitude.toFixed(6),
      [lngField]: longitude.toFixed(6),
    }));

    setKey(crypto.randomUUID());
    setErrors(prev => ({
      ...prev,
      [latField]: undefined,
      [lngField]: undefined,
    }));
    setMessage(null);
  };
const updateAddress = useCallback(
  (point: "pickup" | "dropoff", address: string) => {
    const addressField =
      point === "pickup" ? "pickupAddress" : "dropoffAddress";

    setForm((f) => ({
      ...f,
      [addressField]: address,
    }));

    setKey(crypto.randomUUID());

    setErrors((prev) => ({
      ...prev,
      [addressField]: undefined,
    }));
  },
  [],
);
const updatePickupAddress = useCallback(
  (address: string) => updateAddress("pickup", address),
  [updateAddress],
);

const updateDropoffAddress = useCallback(
  (address: string) => updateAddress("dropoff", address),
  [updateAddress],
);
  function validate(): Errors {
    const result: Errors = {};
    const name = form.recipientName.trim();
    const phone = form.recipientPhone.replace(/[\s.-]/g, "");
    const addressFields: FieldName[] = [
      "pickupAddress",
      "dropoffAddress",
    ];

    if (name.length < 2)
      result.recipientName = "Tên người nhận phải có ít nhất 2 ký tự.";
    else if (name.length > 150)
      result.recipientName = "Tên người nhận không được quá 150 ký tự.";

    if (!/^(?:0|\+84)(?:3|5|7|8|9)\d{8}$/.test(phone))
      result.recipientPhone =
        "Nhập số điện thoại di động Việt Nam hợp lệ (VD: 0912345678).";

    const weight = Number(form.weightKg);
    if (!Number.isFinite(weight) || weight < 0.01 || weight > 100)
      result.weightKg = "Khối lượng phải từ 0,01 đến 100 kg.";
    else if (Math.abs(weight * 1000 - Math.round(weight * 1000)) > 1e-8)
      result.weightKg = "Khối lượng chỉ được tối đa 3 chữ số thập phân.";

    for (const name of addressFields) {
      const value = form[name].trim();
      if (value.length < 5)
        result[name] = "Địa chỉ phải có ít nhất 5 ký tự.";
      else if (value.length > 255)
        result[name] = "Địa chỉ không được quá 255 ký tự.";
    }

    const coordinates: [FieldName, number, number][] = [
      ["pickupLat", Number(form.pickupLat), -90],
      ["pickupLng", Number(form.pickupLng), -180],
      ["dropoffLat", Number(form.dropoffLat), -90],
      ["dropoffLng", Number(form.dropoffLng), -180],
    ];

    for (const [name, value, min] of coordinates) {
      const max = Math.abs(min);
      if (!Number.isFinite(value) || value < min || value > max) {
        result[name] = `Giá trị phải nằm trong khoảng ${min} đến ${max}.`;
      }
    }

    return result;
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();

    const validation = validate();
    setErrors(validation);

    if (Object.keys(validation).length > 0) {
      setMessage({
        ok: false,
        text: "Vui lòng kiểm tra lại các trường được đánh dấu.",
      });
      return;
    }

    setSubmitting(true);
    setMessage(null);

    try {
      const response = await fetch("/api/v1/shipments", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token.trim()}`,
          "Content-Type": "application/json",
          "Idempotency-Key": key,
        },
        body: JSON.stringify({
          recipientName: form.recipientName.trim(),
          recipientPhone: form.recipientPhone.replace(/[\s.-]/g, ""),
          weightKg: Number(form.weightKg),
          pickup: {
            address: form.pickupAddress.trim(),
            coordinates: {
              latitude: Number(form.pickupLat),
              longitude: Number(form.pickupLng),
            },
          },
          dropoff: {
            address: form.dropoffAddress.trim(),
            coordinates: {
              latitude: Number(form.dropoffLat),
              longitude: Number(form.dropoffLng),
            },
          },
        }),
      });

      const data = (await response.json().catch(() => ({}))) as {
        trackingCode?: string;
        message?: string;
      };

      if (!response.ok) {
        setMessage({
          ok: false,
          text: data.message ?? `Tạo đơn thất bại (HTTP ${response.status})`,
        });
        return;
      }

      setMessage({
        ok: true,
        text: `Đã tạo vận đơn ${data.trackingCode ?? ""}`,
      });
      setForm(initial);
      setErrors({});
      setKey(crypto.randomUUID());
      onCreated();
    } catch {
      setMessage({
        ok: false,
        text: "Không kết nối được máy chủ. Có thể bấm gửi lại.",
      });
    } finally {
      setSubmitting(false);
    }
  }

  const field = (
    label: string,
    name: FieldName,
    type = "text",
    attrs: {
  min?: number;
  max?: number;
  step?: number | "any";
  maxLength?: number;
  inputMode?: "numeric" | "decimal" | "tel";
  readOnly?: boolean;
} = {},
  ) => (
    <label className="form-field">
      {label} *
      <input
        type={type}
        value={form[name]}
        onChange={set(name)}
        disabled={submitting}
        required
        {...attrs}
      />
      {errors[name] && (
        <small className="field-error">{errors[name]}</small>
      )}
    </label>
  );

  return (
    <section className="shipment-panel" aria-label="Tạo vận đơn">
      <div className="panel-heading">
        <h3>Tạo vận đơn mới</h3>
      </div>

      <form className="create-form" onSubmit={submit} noValidate>
        {field("Tên người nhận", "recipientName", "text", {
          maxLength: 150,
        })}
        {field("Số điện thoại", "recipientPhone", "tel", {
          maxLength: 20,
          inputMode: "tel",
        })}
        {field("Khối lượng (kg)", "weightKg", "number", {
          min: 0.01,
          max: 100,
          step: 0.001,
        })}

               {field("Địa chỉ lấy hàng", "pickupAddress", "text", {
          maxLength: 255,
        })}

        <div className="location-picker-field">
          <strong>Chọn vị trí lấy hàng</strong>
          <LocationPicker
            latitude={Number(form.pickupLat)}
            longitude={Number(form.pickupLng)}
            onChange={(lat, lng) =>
              updateCoordinates("pickup", lat, lng)
            }
            onAddressChange={updatePickupAddress}
            disabled={submitting}
          />
        </div>

        {field("Vĩ độ điểm lấy", "pickupLat", "number", {
          min: -90,
          max: 90,
          step: "any",
          readOnly: true,
        })}
        {field("Kinh độ điểm lấy", "pickupLng", "number", {
          min: -180,
          max: 180,
          step: "any",
          readOnly: true,
        })}

        {field("Địa chỉ giao hàng", "dropoffAddress", "text", {
          maxLength: 255,
        })}

        <div className="location-picker-field">
          <strong>Chọn vị trí giao hàng</strong>
          <LocationPicker
            latitude={Number(form.dropoffLat)}
            longitude={Number(form.dropoffLng)}
            onChange={(lat, lng) =>
              updateCoordinates("dropoff", lat, lng)
            }
           onAddressChange={updateDropoffAddress}
            disabled={submitting}
          />
        </div>

        {field("Vĩ độ điểm giao", "dropoffLat", "number", {
          min: -90,
          max: 90,
          step: "any",
          readOnly: true,
        })}
        {field("Kinh độ điểm giao", "dropoffLng", "number", {
          min: -180,
          max: 180,
          step: "any",
          readOnly: true,
        })}

        <button type="submit" disabled={submitting}>
          {submitting ? "Đang tạo..." : "Tạo vận đơn"}
        </button>
      </form>

      {message && (
        <p
          className={message.ok ? "success-message" : "error-message"}
          role="status"
        >
          {message.text}
        </p>
      )}
    </section>
  );
}
