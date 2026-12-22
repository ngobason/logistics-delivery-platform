import { useSessionFetch } from "./auth-session";
import { useCallback, useEffect, useRef, useState } from "react";
import LocationPicker from "./LocationPicker";
import { normalizePromisedDeliveryAt } from "./shipment-date";
import { Icon } from "./ui";
import { externalProviderMode } from "./external-providers";
import { isCoordinates } from "./delivery-route";
type Props = {
  token: string;
  role: "CUSTOMER" | "DISPATCHER";
  onCreated: () => void;
  onCancel?: () => void;
  onDraftChange?: (dirty: boolean) => void;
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
type Point = "pickup" | "dropoff";
function mapPosition(form: typeof initial, point: Point): [number, number] {
  return [Number(form[`${point}Lat`] || "NaN"), Number(form[`${point}Lng`] || "NaN")];
}
const initialMapPositions = { pickup: mapPosition(initial, "pickup"), dropoff: mapPosition(initial, "dropoff") };
type Errors = Partial<
  Record<FieldName | "promisedDeliveryAt" | "customerId", string>
>;

export function CreateShipmentForm({
  token,
  role,
  onCreated,
  onCancel,
  onDraftChange,
}: Props) {
  const apiFetch = useSessionFetch();
  const [form, setForm] = useState(initial);
  const azureMaps = externalProviderMode() === "azure";
  const [mapPositions, setMapPositions] = useState(initialMapPositions);
  const [customerId, setCustomerId] = useState("");
  const [activePoint, setActivePoint] = useState<"pickup" | "dropoff">(
    "pickup",
  );
  const formRef = useRef<HTMLFormElement>(null);
  const busy = useRef(false);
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
  const [touched, setTouched] = useState(false);
  const otherPoint = activePoint === "pickup" ? "dropoff" : "pickup";
  const [mapLat, mapLng] = azureMaps ? mapPositions[activePoint] : mapPosition(form, activePoint);

  function commitMapPosition(point: Point, position: [number, number]) {
    const [latitude, longitude] = position;
    if (!azureMaps || !isCoordinates({ latitude, longitude })) return;
    setMapPositions(previous => previous[point][0] === latitude && previous[point][1] === longitude
      ? previous : { ...previous, [point]: position });
  }
  const dirty =
    touched &&
    (customerId !== "" ||
      promisedDeliveryAt !== "" ||
      Object.keys(initial).some(
        (name) => form[name as FieldName] !== initial[name as FieldName],
      ));
  useEffect(() => {
    onDraftChange?.(dirty || submitting || retryPending);
  }, [dirty, submitting, retryPending, onDraftChange]);

  const set = (name: FieldName) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setTouched(true);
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
    setTouched(true);
    const latField = point === "pickup" ? "pickupLat" : "dropoffLat";
    const lngField = point === "pickup" ? "pickupLng" : "dropoffLng";
    const addressField =
      point === "pickup" ? "pickupAddress" : "dropoffAddress";
    const lat = latitude.toFixed(6);
    const lng = longitude.toFixed(6);
    commitMapPosition(point, [Number(lat), Number(lng)]);

    setForm((f) => ({
      ...f,
      [latField]: lat,
      [lngField]: lng,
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
    const addressFields: FieldName[] = ["pickupAddress", "dropoffAddress"];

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
      if (value.length < 1) result[name] = "Địa chỉ không được để trống.";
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
      if (!form[name].trim() || !Number.isFinite(value) || value < min || value > max) {
        result[name] = `Giá trị phải nằm trong khoảng ${min} đến ${max}.`;
      }
    }

    const promisedDelivery = normalizePromisedDeliveryAt(
      promisedDeliveryAt,
      createdAt,
    );
    if (!promisedDelivery.valid) {
      result.promisedDeliveryAt =
        promisedDelivery.error === "not-after-creation"
          ? "Th\u1eddi gian cam k\u1ebft ph\u1ea3i sau th\u1eddi \u0111i\u1ec3m t\u1ea1o \u0111\u01a1n."
          : "Th\u1eddi gian cam k\u1ebft kh\u00f4ng h\u1ee3p l\u1ec7.";
    }

    return result;
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy.current) return;

    const isRetry = retryPending && pendingRequestRef.current !== null;
    const createdAt = new Date();
    const validation = isRetry ? {} : validate(createdAt);

    if (
      !isRetry &&
      role === "DISPATCHER" &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        customerId.trim(),
      )
    )
      validation.customerId = "Nhập mã khách hàng hợp lệ ở định dạng UUID.";

    setErrors(validation);

    if (Object.keys(validation).length > 0) {
      const first =
        role === "DISPATCHER" && validation.customerId
          ? "customerId"
          : Object.keys(validation)[0];
      const input = formRef.current?.querySelector<HTMLInputElement>(`[name="${first}"]`);
      const details = input?.closest("details");
      if (details) details.open = true;
      input?.focus();
      setMessage({
        ok: false,
        text: "Vui lòng kiểm tra lại các trường được đánh dấu.",
      });
      return;
    }
    busy.current = true;
    setSubmitting(true);
    setMessage(null);
    if (!pendingRequestRef.current) {
      const requestPayload = {
        promisedDeliveryAt: normalizePromisedDeliveryAt(
          promisedDeliveryAt,
          createdAt,
        ).value,
        ...(role === "DISPATCHER" ? { customerId: customerId.trim() } : {}),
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
      setMapPositions(initialMapPositions);
      setCustomerId("");
      setTouched(false);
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
      busy.current = false;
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
      onBlur?: () => void;
    } = {},
  ) => (
    <label className="form-field">
      {label} *
      <input
        name={name}
        aria-invalid={Boolean(errors[name])}
        aria-describedby={errors[name] ? `error-${name}` : undefined}
        type={type}
        value={form[name]}
        onChange={set(name)}
        disabled={submitting || retryPending}
        required
        {...attrs}
      />
      {errors[name] && (
        <small className="field-error" id={`error-${name}`}>
          {errors[name]}
        </small>
      )}
    </label>
  );

  function cancel() {
    if (submitting || retryPending) return;
    if (dirty && !window.confirm("Bạn muốn bỏ các thay đổi của vận đơn này?"))
      return;
    setForm(initial);
    setMapPositions(initialMapPositions);
    setTouched(false);
    setCustomerId("");
    setPromisedDeliveryAt("");
    setErrors({});
    setMessage(null);
    setManualAddress({ pickup: false, dropoff: false });
    setKey(crypto.randomUUID());
    onCancel?.();
  }
  return (
    <section aria-label="Tạo vận đơn">
      <form ref={formRef} className="create-form" onSubmit={submit} noValidate>
        <section className="shipment-panel form-section">
          <div className="panel-heading">
            <span className="step-number">01</span>
            <h3>Người nhận và kiện hàng</h3>
          </div>
          <div className="form-section-body">
            {role === "DISPATCHER" && (
              <label className="form-field">
                <span>Mã khách hàng *</span>
                <input
                  name="customerId"
                  value={customerId}
                  onChange={(event) => {
                    setCustomerId(event.target.value);
                    setTouched(true);
                    setErrors((current) => ({
                      ...current,
                      customerId: undefined,
                    }));
                  }}
                  placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                  required
                  disabled={submitting || retryPending}
                  aria-invalid={Boolean(errors.customerId)}
                  aria-describedby="customer-id-hint customer-id-error"
                />
                <small id="customer-id-hint">
                  Nhập UUID của tài khoản khách hàng cần tạo vận đơn.
                </small>
                {errors.customerId && (
                  <small className="field-error" id="customer-id-error">
                    {errors.customerId}
                  </small>
                )}
              </label>
            )}
            {field("Tên người nhận", "recipientName", "text", {
              maxLength: 150,
            })}
            {field("Số điện thoại", "recipientPhone", "tel", {
              maxLength: 20,
              inputMode: "tel",
            })}
            {field("Khối lượng (kg)", "weightKg", "number", {
              min: 0,
              step: "any",
            })}
            <label className="form-field" htmlFor="promised-delivery-at">
              Thời gian giao cam kết (không bắt buộc)
              <input
                id="promised-delivery-at"
                name="promisedDeliveryAt"
                type="datetime-local"
                value={promisedDeliveryAt}
                onChange={(event) => {
                  setPromisedDeliveryAt(event.target.value);
                  setTouched(true);
                  setKey(crypto.randomUUID());
                  setErrors((previous) => ({
                    ...previous,
                    promisedDeliveryAt: undefined,
                  }));
                  setMessage(null);
                }}
                disabled={submitting || retryPending}
                aria-invalid={Boolean(errors.promisedDeliveryAt)}
              />
              <small>Theo múi giờ trên thiết bị của bạn.</small>
              {errors.promisedDeliveryAt && (
                <small className="field-error">
                  {errors.promisedDeliveryAt}
                </small>
              )}
            </label>
            <p className="form-help">
              Các trường có dấu * là bắt buộc. Có thể nhập địa chỉ thủ công nếu
              không tìm được địa chỉ từ bản đồ.
            </p>
          </div>
        </section>
        <section className="shipment-panel form-section">
          <div className="panel-heading">
            <span className="step-number">02</span>
            <h3>Hành trình</h3>
          </div>
          <div className="form-section-body">
            <div className="journey-form-fields">
              {field("Địa chỉ lấy hàng", "pickupAddress", "text", {
                maxLength: 255,
              })}
              {field("Địa chỉ giao hàng", "dropoffAddress", "text", {
                maxLength: 255,
              })}
            </div>
            <div
              className="point-switch"
              role="group"
              aria-label="Điểm đang chỉnh"
            >
              <button
                type="button"
                className={activePoint === "pickup" ? "active" : ""}
                aria-pressed={activePoint === "pickup"}
                onClick={() => setActivePoint("pickup")}
              >
                <span className="point-letter">L</span>Ghim điểm lấy
              </button>
              <button
                type="button"
                className={activePoint === "dropoff" ? "active" : ""}
                aria-pressed={activePoint === "dropoff"}
                onClick={() => setActivePoint("dropoff")}
              >
                <span className="point-letter dropoff">G</span>Ghim điểm giao
              </button>
            </div>
            <LocationPicker
              latitude={mapLat}
              longitude={mapLng}
              point={activePoint}
              otherPosition={azureMaps ? mapPositions[otherPoint] : mapPosition(form, otherPoint)}
              onChange={(lat, lng) => updateCoordinates(activePoint, lat, lng)}
              onAddressChange={
                activePoint === "pickup"
                  ? updatePickupAddress
                  : updateDropoffAddress
              }
              token={token}
              manualAddress={manualAddress[activePoint]}
              disabled={submitting || retryPending}
            />
            <details className="coordinates-details">
              <summary>Nhập hoặc xem tọa độ hai điểm</summary>
              <p>Nhập vĩ độ (−90 đến 90), kinh độ (−180 đến 180) khi bản đồ không khả dụng. Kiểm tra tọa độ trước khi tạo đơn.</p>
              <div>
                {field("Vĩ độ điểm lấy", "pickupLat", "number", {
                  onBlur: () => commitMapPosition("pickup", mapPosition(form, "pickup")),
                  step: "any",
                  min: -90, max: 90,
                })}
                {field("Kinh độ điểm lấy", "pickupLng", "number", {
                  onBlur: () => commitMapPosition("pickup", mapPosition(form, "pickup")),
                  step: "any",
                  min: -180, max: 180,
                })}
                {field("Vĩ độ điểm giao", "dropoffLat", "number", {
                  onBlur: () => commitMapPosition("dropoff", mapPosition(form, "dropoff")),
                  step: "any",
                  min: -90, max: 90,
                })}
                {field("Kinh độ điểm giao", "dropoffLng", "number", {
                  onBlur: () => commitMapPosition("dropoff", mapPosition(form, "dropoff")),
                  step: "any",
                  min: -180, max: 180,
                })}
              </div>
            </details>
          </div>
        </section>
        <div className="form-actions">
          <span>Kiểm tra thông tin trước khi tạo vận đơn.</span>
          <div>
            <button
              type="button"
              className="secondary-button"
              onClick={cancel}
              disabled={submitting || retryPending}
            >
              Hủy
            </button>
            <button type="submit" disabled={submitting}>
              <Icon name="plus" />
              {submitting
                ? "Đang tạo..."
                : retryPending
                  ? "Gửi lại vận đơn"
                  : "Tạo vận đơn"}
            </button>
          </div>
        </div>
      </form>
      {message && (
        <p
          className={message.ok ? "success-message" : "error-message"}
          role={message.ok ? "status" : "alert"}
        >
          {message.text}
        </p>
      )}
    </section>
  );
}
