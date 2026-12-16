import { useSessionFetch } from "./auth-session";
import { useCallback, useRef, useState } from "react";
import LocationPicker from "./LocationPicker";
import { normalizePromisedDeliveryAt } from "./shipment-date";
type Props = {
  token: string;
  role: "CUSTOMER" | "DISPATCHER";
  onCreated: () => void;
};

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
type Errors = Partial<Record<FieldName | "promisedDeliveryAt", string>>;

export function CreateShipmentForm({ token, role, onCreated }: Props) {
  const apiFetch = useSessionFetch();
  const [form, setForm] = useState(initial);
  const [customerId, setCustomerId] = useState("");
  const [key, setKey] = useState(() => crypto.randomUUID());
  const pendingRequestRef = useRef<{
  key: string;
  body: string;
} | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [retryPending, setRetryPending] = useState(false);
  const [manualAddress, setManualAddress] = useState({
  pickup: false,
  dropoff: false,
});
  const [errors, setErrors] = useState<Errors>({});
  const [message, setMessage] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const [promisedDeliveryAt, setPromisedDeliveryAt] = useState("");

const set = (name: FieldName) =>
  (e: React.ChangeEvent<HTMLInputElement>) => {
    setForm((f) => ({ ...f, [name]: e.target.value }));

    if (name === "pickupAddress" || name === "dropoffAddress") {
      const point = name === "pickupAddress" ? "pickup" : "dropoff";

      setManualAddress((prev) => ({
        ...prev,
        [point]: true,
      }));
    }

    setKey(crypto.randomUUID());
    setErrors((prev) => ({ ...prev, [name]: undefined }));
    setMessage(null);
  };
const updateCoordinates = (
  point: "pickup" | "dropoff",
  latitude: number,
  longitude: number,
) => {
  const latField = point === "pickup" ? "pickupLat" : "dropoffLat";
  const lngField = point === "pickup" ? "pickupLng" : "dropoffLng";
  const addressField =
    point === "pickup" ? "pickupAddress" : "dropoffAddress";

  setForm((f) => ({
    ...f,
    [latField]: latitude.toFixed(6),
    [lngField]: longitude.toFixed(6),
    [addressField]: "",
  }));

  setKey(crypto.randomUUID());

  setManualAddress((prev) => ({
    ...prev,
    [point]: false,
  }));

  setErrors((prev) => ({
    ...prev,
    [latField]: undefined,
    [lngField]: undefined,
    [addressField]: undefined,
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
  function validate(createdAt: Date): Errors {
    const result: Errors = {};
    const name = form.recipientName.trim();
    const phone = form.recipientPhone.replace(/[\s.-]/g, "");
    const addressFields: FieldName[] = [
      "pickupAddress",
      "dropoffAddress",
    ];

    if (name.length < 1)
  result.recipientName = "Tên người nhận không được để trống.";
else if (name.length > 150)
  result.recipientName = "Tên người nhận không được quá 150 ký tự.";

if (phone.length < 1 || phone.length > 20)
  result.recipientPhone = "Số điện thoại phải có từ 1 đến 20 ký tự.";

const weight = Number(form.weightKg);
if (!Number.isFinite(weight) || weight <= 0)
  result.weightKg = "Khối lượng phải là số lớn hơn 0.";

    for (const name of addressFields) {
      const value = form[name].trim();
      if (value.length < 1)
  result[name] = "Địa chỉ không được để trống.";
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

    const promisedDelivery = normalizePromisedDeliveryAt(promisedDeliveryAt, createdAt);
    if (!promisedDelivery.valid) {
      result.promisedDeliveryAt = promisedDelivery.error === "not-after-creation"
        ? "Th\u1eddi gian cam k\u1ebft ph\u1ea3i sau th\u1eddi \u0111i\u1ec3m t\u1ea1o \u0111\u01a1n."
        : "Th\u1eddi gian cam k\u1ebft kh\u00f4ng h\u1ee3p l\u1ec7.";
    }

    return result;
  }

async function submit(e: React.FormEvent) {
  e.preventDefault();

  const isRetry = retryPending && pendingRequestRef.current !== null;
  const createdAt = new Date();
  const validation = isRetry ? {} : validate(createdAt);

  if (!isRetry && role === "DISPATCHER" && !customerId.trim()) {
    setMessage({
      ok: false,
      text: "Vui lòng nhập Customer ID của khách hàng.",
    });
    return;
  }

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
    if (!pendingRequestRef.current) {
    const requestPayload = {
  promisedDeliveryAt: normalizePromisedDeliveryAt(promisedDeliveryAt, createdAt).value,
  ...(role === "DISPATCHER"
    ? { customerId: customerId.trim() }
    : {}),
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
};

  pendingRequestRef.current = {
    key,
    body: JSON.stringify(requestPayload),
  };
}

    try {
      const response = await apiFetch("/api/v1/shipments", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token.trim()}`,
          "Content-Type": "application/json",
          "Idempotency-Key": pendingRequestRef.current.key,
        },
        body: pendingRequestRef.current.body,
      });

      const data = (await response.json().catch(() => ({}))) as {
        trackingCode?: string;
        message?: string;
      };

if (!response.ok) {
  if (response.status >= 500) {
    setRetryPending(true);
  } else {
    pendingRequestRef.current = null;
    setKey(crypto.randomUUID());
    setRetryPending(false);
  }

  setMessage({
    ok: false,
    text:
      data.message ??
      (response.status >= 500
        ? `Máy chủ gặp lỗi (HTTP ${response.status}). Vui lòng gửi lại.`
        : `Tạo đơn thất bại (HTTP ${response.status})`),
  });
  return;
}

      setMessage({
        ok: true,
        text: `Đã tạo vận đơn ${data.trackingCode ?? ""}`,
      });
      setForm(initial);
      setPromisedDeliveryAt("");
      setErrors({});
      setKey(crypto.randomUUID());
      pendingRequestRef.current = null;
      setRetryPending(false);
      onCreated();
    } catch {
      setRetryPending(true);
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
       disabled={submitting || retryPending}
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
        {role === "DISPATCHER" && (
  <label className="form-field">
    <span>Customer ID</span>
    <input
      type="text"
      value={customerId}
      onChange={(e) => setCustomerId(e.target.value)}
      placeholder="Nhập ID tài khoản khách hàng"
      required
      disabled={submitting || retryPending}
    />
  </label>
)}
        {field("Số điện thoại", "recipientPhone", "tel", {
          maxLength: 20,
          inputMode: "tel",
        })}
        {field("Khối lượng (kg)", "weightKg", "number", {
  min: 0,
  step: "any",
})}

               {field("Địa chỉ lấy hàng", "pickupAddress", "text", {
          maxLength: 255,
        })}

        <label className="form-field" htmlFor="promised-delivery-at">
          Th&#7901;i gian giao cam k&#7871;t (kh&#244;ng b&#7855;t bu&#7897;c)
          <input
            id="promised-delivery-at"
            type="datetime-local"
            value={promisedDeliveryAt}
            onChange={(event) => {
              setPromisedDeliveryAt(event.target.value);
              setKey(crypto.randomUUID());
              setErrors((previous) => ({ ...previous, promisedDeliveryAt: undefined }));
              setMessage(null);
            }}
            disabled={submitting || retryPending}
            aria-invalid={Boolean(errors.promisedDeliveryAt)}
          />
          {errors.promisedDeliveryAt && (
            <small className="field-error">{errors.promisedDeliveryAt}</small>
          )}
        </label>

        <div className="location-picker-field">
          <strong>Chọn vị trí lấy hàng</strong>
         <LocationPicker
  latitude={Number(form.pickupLat)}
  longitude={Number(form.pickupLng)}
  onChange={(lat, lng) =>
    updateCoordinates("pickup", lat, lng)
  }
  onAddressChange={updatePickupAddress}
  token={token}
  manualAddress={manualAddress.pickup}
  disabled={submitting || retryPending}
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
  token={token}
  manualAddress={manualAddress.dropoff}
disabled={submitting || retryPending}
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
  {submitting
    ? "Đang tạo..."
    : retryPending
      ? "Gửi lại vận đơn"
      : "Tạo vận đơn"}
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
