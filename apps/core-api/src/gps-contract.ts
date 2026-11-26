import { z } from "zod";

export const locationSchema = z.strictObject({
  eventId: z.uuid(),
  shipmentId: z.uuid().nullable().optional(),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  speedKmh: z.number().min(0).max(9999.99).nullable().optional(),
  heading: z.number().int().min(0).max(359).nullable().optional(),
  sequenceNumber: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  recordedAt: z.iso.datetime({ offset: true }).transform(value => new Date(value).toISOString()),
});

export const locationBatchSchema = z.strictObject({
  events: z.array(locationSchema).min(1).max(100),
});

export const gpsEventSchema = z.strictObject({
  eventId: z.uuid(),
  eventType: z.literal("DRIVER_LOCATION_RECORDED"),
  schemaVersion: z.literal(1),
  driverId: z.uuid(),
  shipmentId: z.uuid().nullable(),
  receivedAt: z.iso.datetime(),
  data: locationSchema.omit({ eventId: true, shipmentId: true }),
});

export type GpsEvent = z.infer<typeof gpsEventSchema>;
export type LiveLocation = z.infer<typeof locationSchema> & {
  driverId: string;
  shipmentId: string | null;
  receivedAt: string;
};

export const trackingUpdateSchema = z.strictObject({
  eventId: z.uuid(),
  eventType: z.literal("TRACKING_LOCATION_UPDATED"),
  schemaVersion: z.literal(1),
  occurredAt: z.iso.datetime(),
  data: locationSchema.extend({
    driverId: z.uuid(),
    shipmentId: z.uuid().nullable(),
    receivedAt: z.iso.datetime(),
  }),
}).refine(event => event.eventId === event.data.eventId, "Tracking event identity must match its location");

// Timestamp is primary so a device can restart its sequence counter. Old offline
// points remain in history, but never move a marker backwards in time.
export function isNewer(a: LiveLocation, b: LiveLocation): boolean {
  return Date.parse(a.recordedAt) > Date.parse(b.recordedAt) ||
    (Date.parse(a.recordedAt) === Date.parse(b.recordedAt) && a.sequenceNumber > b.sequenceNumber);
}
